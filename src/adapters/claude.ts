/**
 * Claude Code sessions: `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.
 * Append-only; each line is one record. `user` lines carry the prompt (string
 * content) or tool results (`tool_result` blocks); `assistant` lines carry one
 * content block each (`text`, `thinking`, `tool_use`). A `tool_use` is paired
 * with the `tool_result` that names its id. `ai-title` lines hold the title.
 * Subagent (sidechain) lines are skipped: the parent session records their result.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import type { Config } from "../core/config.ts";
import { gitRootFor, projectSlug } from "../core/repos.ts";
import type { RawEvent, SessionRef } from "../core/types.ts";
import type { SourceAdapter } from "./types.ts";

interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface Line {
  type?: string;
  timestamp?: string;
  cwd?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  aiTitle?: string;
  message?: { content?: string | Block[] };
}

interface Meta {
  project: string;
  startedAt?: string;
  title?: string;
}

/** transcript -> metadata; module-level because the daemon rebuilds adapters on every poll. */
const metaCache = new Map<string, { mtimeMs: number; size: number; meta: Meta }>();

export class ClaudeAdapter implements SourceAdapter {
  readonly id = "claude";
  private readonly projectsDir: string;

  constructor(private readonly cfg: Config) {
    this.projectsDir = path.join(cfg.sources.claudeHome, "projects");
  }

  async *discover(): AsyncIterable<SessionRef> {
    const dirs = await fsp.readdir(this.projectsDir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dir = path.join(this.projectsDir, d.name);
      const files = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const file = path.join(dir, f.name);
        const stat = await fsp.stat(file).catch(() => null);
        if (!stat || stat.size === 0) continue;
        const meta = await this.meta(file, stat);
        if (!meta) continue;
        yield {
          tool: this.id,
          project: meta.project,
          sessionId: f.name.slice(0, -".jsonl".length),
          sourcePath: file,
          startedAt: meta.startedAt ?? stat.birthtime.toISOString(),
          ...(meta.title ? { title: meta.title } : {}),
          mtime: stat.mtime.toISOString(),
        };
      }
    }
  }

  /** Null for a transcript that holds no conversation (only housekeeping records). */
  private async meta(file: string, stat: fs.Stats): Promise<Meta | null> {
    const hit = metaCache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.meta.project ? hit.meta : null;
    let startedAt: string | undefined;
    let cwd: string | undefined;
    let title: string | undefined;
    let sawMessage = false;
    for await (const { l } of lines(file)) {
      if (l.type === "ai-title" && l.aiTitle) title = l.aiTitle;
      if (l.isSidechain) continue;
      if (l.type === "user" || l.type === "assistant") {
        sawMessage = true;
        startedAt ??= l.timestamp;
        cwd ??= l.cwd;
      }
    }
    const dir = cwd ? gitRootFor(cwd) ?? cwd : undefined;
    const meta: Meta = {
      project: sawMessage ? (dir ? projectSlug(dir) : "unknown") : "",
      ...(startedAt ? { startedAt } : {}),
      ...(title ? { title } : {}),
    };
    metaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
    return meta.project ? meta : null;
  }

  async *read(session: SessionRef): AsyncIterable<RawEvent> {
    const base = { tool: this.id, project: session.project, sessionId: session.sessionId };
    const rel = path.relative(this.cfg.sources.claudeHome, session.sourcePath).split(path.sep).join("/");
    const fallbackTs = session.startedAt ?? new Date().toISOString();
    const started = new Map<string, { name: string; args: unknown; ts: string }>();
    for await (const { l, n } of lines(session.sourcePath)) {
      if (l.isSidechain || (l.type !== "user" && l.type !== "assistant")) continue;
      const ts = l.timestamp ?? fallbackTs;
      const content = l.message?.content;
      if (l.type === "user") {
        if (l.isMeta) continue;
        if (typeof content === "string") {
          const text = cleanPrompt(content);
          if (text) yield { ...base, ts, actor: "user", kind: "prompt", text };
          continue;
        }
        for (const b of content ?? []) {
          if (b.type === "text" && b.text) {
            const text = cleanPrompt(b.text);
            if (text) yield { ...base, ts, actor: "user", kind: "prompt", text };
          } else if (b.type === "tool_result" && b.tool_use_id) {
            const s = started.get(b.tool_use_id);
            if (!s) continue;
            started.delete(b.tool_use_id);
            yield {
              ...base,
              ts: s.ts,
              actor: "tool",
              kind: "tool_call",
              call: {
                callId: b.tool_use_id,
                name: s.name,
                args: s.args,
                result: resultOf(b.content),
                isError: b.is_error === true,
                ref: { source: "claude", path: rel, line: n },
              },
            };
          }
        }
      } else {
        if (typeof content === "string") {
          if (content.trim()) yield { ...base, ts, actor: "assistant", kind: "response", text: content };
          continue;
        }
        for (const b of content ?? []) {
          if (b.type === "text" && b.text?.trim()) yield { ...base, ts, actor: "assistant", kind: "response", text: b.text };
          else if (b.type === "tool_use" && b.id) started.set(b.id, { name: b.name ?? "unknown", args: b.input, ts });
        }
      }
    }
    // Calls that never returned (interrupted turns) are kept without a result.
    for (const [callId, s] of started) {
      yield { ...base, ts: s.ts, actor: "tool", kind: "tool_call", call: { callId, name: s.name, args: s.args, isError: false } };
    }
  }
}

/** Slash-command echoes, local-command output, and interrupt markers are not prompts. */
function cleanPrompt(text: string): string {
  const t = text.trim();
  if (!t || t.startsWith("<local-command-") || t.startsWith("<command-name>") || t.startsWith("[Request interrupted")) return "";
  return t;
}

function resultOf(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content
    .map((c: Block) => (c.type === "text" ? c.text : c.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

async function* lines(file: string): AsyncIterable<{ l: Line; n: number }> {
  const input = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const text of rl) {
      n++;
      if (!text.trim()) continue;
      try {
        yield { l: JSON.parse(text) as Line, n };
      } catch {
        // a torn last line while Claude Code is writing
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
}
