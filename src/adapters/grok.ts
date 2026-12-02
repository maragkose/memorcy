/**
 * Grok CLI (xAI) sessions: `~/.grok/sessions/<url-encoded-cwd>/<session-id>/`.
 *   summary.json       title, cwd, created/updated times
 *   chat_history.jsonl what the model saw: `user`, `assistant` (with `tool_calls`),
 *                      `tool_result` lines, plus `system` and `reasoning` that are skipped
 *   updates.jsonl      the ACP update stream; read only for timestamps and tool status,
 *                      because chat_history carries none
 * A user prompt is the `<user_query>` block of a non-synthetic `user` line.
 * Subagent sessions run in `~/.grok/worktrees/<dir>/<subagent-id>`, where `<dir>` is the
 * repo's path below $HOME with dashes (`dev-pianoroom`); they map to the parent's project.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import type { Config } from "../core/config.ts";
import { gitRootFor, projectSlug } from "../core/repos.ts";
import type { RawEvent, SessionRef } from "../core/types.ts";
import type { SourceAdapter } from "./types.ts";

interface Summary {
  info?: { id?: string; cwd?: string };
  session_summary?: string;
  generated_title?: string;
  created_at?: string;
  git_root_dir?: string;
}

interface ChatLine {
  type: string;
  content?: unknown;
  synthetic_reason?: string;
  prompt_index?: number;
  tool_calls?: Array<{ id: string; name: string; arguments?: string }>;
  tool_call_id?: string;
}

interface Timeline {
  promptTs: Map<number, string>;
  callTs: Map<string, string>;
  failed: Set<string>;
}

export class GrokAdapter implements SourceAdapter {
  readonly id = "grok";
  private readonly sessionsDir: string;

  constructor(private readonly cfg: Config) {
    this.sessionsDir = path.join(cfg.sources.grokHome, "sessions");
  }

  async *discover(): AsyncIterable<SessionRef> {
    const cwdDirs = await fsp.readdir(this.sessionsDir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    for (const cwdDir of cwdDirs) {
      if (!cwdDir.isDirectory()) continue;
      const dir = path.join(this.sessionsDir, cwdDir.name);
      const sessions = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
      for (const s of sessions) {
        if (!s.isDirectory()) continue;
        const sdir = path.join(dir, s.name);
        const chat = path.join(sdir, "chat_history.jsonl");
        const stat = await fsp.stat(chat).catch(() => null);
        if (!stat || stat.size === 0) continue;
        const sum = await readJson<Summary>(path.join(sdir, "summary.json"));
        const updates = await fsp.stat(path.join(sdir, "updates.jsonl")).catch(() => null);
        const mtime = new Date(Math.max(stat.mtimeMs, updates?.mtimeMs ?? 0));
        const cwd = sum?.info?.cwd ?? decodeURIComponent(cwdDir.name);
        const title = sum?.generated_title ?? sum?.session_summary;
        yield {
          tool: this.id,
          project: this.project(cwd, sum),
          sessionId: s.name,
          sourcePath: chat,
          startedAt: sum?.created_at ?? stat.birthtime.toISOString(),
          ...(title ? { title } : {}),
          mtime: mtime.toISOString(),
          sidecars: { updates: path.join(sdir, "updates.jsonl") },
        };
      }
    }
  }

  private project(cwd: string, sum: Summary | null): string {
    const wt = path.join(this.cfg.sources.grokHome, "worktrees") + path.sep;
    // `worktrees/dev-pianoroom/subagent-<id>` is a checkout of ~/dev/pianoroom: the parent's project.
    if (cwd.startsWith(wt)) {
      const repo = cwd.slice(wt.length).split(path.sep)[0];
      return repo ? `${projectSlug(this.cfg.sources.homeDir)}-${repo}` : "unknown";
    }
    return projectSlug(gitRootFor(cwd) ?? cwd);
  }

  async *read(session: SessionRef): AsyncIterable<RawEvent> {
    const base = { tool: this.id, project: session.project, sessionId: session.sessionId };
    const rel = path.relative(this.cfg.sources.grokHome, session.sourcePath).split(path.sep).join("/");
    const fallbackTs = session.startedAt ?? new Date().toISOString();
    const timeline = await readTimeline(session.sidecars?.updates);
    const pending = new Map<string, { name: string; args: unknown; ts: string }>();
    let ts = fallbackTs;
    for await (const { l, line } of chatLines(session.sourcePath)) {
      if (l.type === "user") {
        if (l.synthetic_reason) continue;
        ts = (l.prompt_index !== undefined && timeline.promptTs.get(l.prompt_index)) || ts;
        const text = userQuery(l.content);
        if (text) yield { ...base, ts, actor: "user", kind: "prompt", text };
      } else if (l.type === "assistant") {
        const first = l.tool_calls?.[0]?.id;
        ts = (first && timeline.callTs.get(first)) || ts;
        const text = typeof l.content === "string" ? l.content.trim() : "";
        if (text) yield { ...base, ts, actor: "assistant", kind: "response", text };
        for (const c of l.tool_calls ?? []) pending.set(c.id, { name: c.name, args: parseArgs(c.arguments), ts: timeline.callTs.get(c.id) ?? ts });
      } else if (l.type === "tool_result" && l.tool_call_id) {
        const s = pending.get(l.tool_call_id);
        if (!s) continue;
        pending.delete(l.tool_call_id);
        yield {
          ...base,
          ts: s.ts,
          actor: "tool",
          kind: "tool_call",
          call: {
            callId: l.tool_call_id,
            name: s.name,
            args: s.args,
            result: l.content,
            isError: timeline.failed.has(l.tool_call_id),
            ref: { source: "grok", path: rel, line },
          },
        };
      }
    }
    for (const [callId, s] of pending) {
      yield { ...base, ts: s.ts, actor: "tool", kind: "tool_call", call: { callId, name: s.name, args: s.args, isError: false } };
    }
  }
}

/** The prompt the user typed: the `<user_query>` text of a user message. */
function userQuery(content: unknown): string {
  const text = Array.isArray(content)
    ? content.map((b: { type?: string; text?: string }) => (b?.type === "text" ? b.text ?? "" : "")).join("\n")
    : typeof content === "string" ? content : "";
  const m = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(text);
  return (m ? m[1]! : "").trim();
}

function parseArgs(raw: string | undefined): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Timestamps and failures from the update stream; empty when the file is missing. */
async function readTimeline(file: string | undefined): Promise<Timeline> {
  const t: Timeline = { promptTs: new Map(), callTs: new Map(), failed: new Set() };
  if (!file || !fs.existsSync(file)) return t;
  const input = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const text of rl) {
      if (!text.includes("user_message_chunk") && !text.includes("\"tool_call")) continue;
      let e: { timestamp_us?: number; timestamp?: number; params?: { update?: Record<string, any> } };
      try {
        e = JSON.parse(text);
      } catch {
        continue;
      }
      const u = e.params?.update;
      if (!u) continue;
      const ms = e.timestamp_us ? e.timestamp_us / 1000 : (e.timestamp ?? 0) * 1000;
      const iso = ms ? new Date(ms).toISOString() : undefined;
      if (u.sessionUpdate === "user_message_chunk" && iso) {
        const idx = u._meta?.promptIndex;
        if (typeof idx === "number" && !t.promptTs.has(idx)) t.promptTs.set(idx, iso);
      } else if (u.sessionUpdate === "tool_call" && iso && u.toolCallId && !t.callTs.has(u.toolCallId)) {
        t.callTs.set(u.toolCallId, iso);
      } else if (u.sessionUpdate === "tool_call_update" && u.status === "failed" && u.toolCallId) {
        t.failed.add(u.toolCallId);
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
  return t;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function* chatLines(file: string): AsyncIterable<{ l: ChatLine; line: number }> {
  const input = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let line = 0;
  try {
    for await (const text of rl) {
      line++;
      if (!text.trim()) continue;
      try {
        yield { l: JSON.parse(text) as ChatLine, line };
      } catch {
        // a torn last line while Grok is writing
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
}
