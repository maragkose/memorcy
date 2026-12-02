/**
 * GitHub Copilot CLI sessions: `~/.copilot/session-state/<uuid>/events.jsonl`,
 * or `session-state/<uuid>.jsonl` from older versions. Both are append-only
 * event logs; user and assistant messages become prompts, and
 * `tool.execution_start` / `_complete` pairs become tool calls.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import type { Config } from "../core/config.ts";
import { gitRootFor, projectSlug } from "../core/repos.ts";
import type { RawEvent, SessionRef } from "../core/types.ts";
import type { SourceAdapter } from "./types.ts";
import { GitSource } from "./git.ts";

interface CopilotEvent {
  type: string;
  timestamp?: string;
  data?: Record<string, any>;
}

interface SessionMeta {
  project: string;
  startedAt?: string;
}

/** events file -> metadata; module-level because the daemon rebuilds adapters on every poll. */
const metaCache = new Map<string, { mtimeMs: number; size: number; meta: SessionMeta }>();
let repoNames: Promise<Set<string>> | undefined;

export class CopilotAdapter implements SourceAdapter {
  readonly id = "copilot";
  private readonly stateDir: string;

  constructor(private readonly cfg: Config) {
    this.stateDir = path.join(cfg.sources.copilotHome, "session-state");
  }

  async *discover(): AsyncIterable<SessionRef> {
    const entries = await fsp.readdir(this.stateDir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    const events = new Map<string, string>();
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith(".jsonl")) events.set(e.name.slice(0, -".jsonl".length), path.join(this.stateDir, e.name));
    }
    for (const e of entries) {
      const file = path.join(this.stateDir, e.name, "events.jsonl");
      if (e.isDirectory() && fs.existsSync(file)) events.set(e.name, file);
    }
    for (const [sid, file] of events) {
      const stat = await fsp.stat(file).catch(() => null);
      if (!stat) continue;
      const ws = await readWorkspaceYaml(path.join(this.stateDir, sid, "workspace.yaml"));
      const meta = await this.meta(file, stat, ws);
      const title = ws.name ?? ws.summary;
      yield {
        tool: this.id,
        project: meta.project,
        sessionId: sid,
        sourcePath: file,
        startedAt: meta.startedAt ?? ws.created_at ?? stat.birthtime.toISOString(),
        ...(title ? { title } : {}),
        mtime: stat.mtime.toISOString(),
      };
    }
  }

  private async meta(file: string, stat: fs.Stats, ws: Record<string, string | undefined>): Promise<SessionMeta> {
    const hit = metaCache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.meta;
    let startedAt: string | undefined;
    let dir = ws.git_root;
    let cwd = ws.cwd;
    const paths: string[] = [];
    for await (const { e } of events(file)) {
      if (e.type === "session.start") {
        startedAt = e.data?.startTime ?? e.timestamp;
        dir ??= e.data?.context?.gitRoot;
        cwd ??= e.data?.context?.cwd;
      } else if (e.type === "tool.execution_start") {
        const p = e.data?.arguments?.path;
        if (typeof p === "string" && path.isAbsolute(p)) paths.push(p);
      }
      if (startedAt && (dir || cwd)) break;
    }
    // Older versions record no working directory. The repo of the first file a
    // tool touched stands in; if it has moved since, a repo of the same name
    // found today; else the folder most touched files share.
    if (!dir && !cwd && paths.length) dir = gitRootFor(paths[0]!) ?? movedRepoRoot(paths, await this.repoNames()) ?? sharedDir(paths);
    dir ??= cwd;
    const meta = { project: dir ? projectSlug(dir) : "unknown", ...(startedAt ? { startedAt } : {}) };
    metaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
    return meta;
  }

  /** Folder names of the git repos on disk today, found once per process. */
  private repoNames(): Promise<Set<string>> {
    if (!this.cfg.git) return Promise.resolve(new Set());
    repoNames ??= new GitSource(this.cfg).discoverRepos()
      .then((repos) => new Set(repos.map((r) => path.basename(r.root))))
      .catch(() => new Set<string>());
    return repoNames;
  }

  async *read(session: SessionRef): AsyncIterable<RawEvent> {
    const base = { tool: this.id, project: session.project, sessionId: session.sessionId };
    const rel = path.relative(this.cfg.sources.copilotHome, session.sourcePath).split(path.sep).join("/");
    const fallbackTs = session.startedAt ?? new Date().toISOString();
    const started = new Map<string, { name: string; args: unknown }>();
    for await (const { e, line } of events(session.sourcePath)) {
      const d = e.data ?? {};
      const ts = e.timestamp ?? fallbackTs;
      if (e.type === "user.message" && typeof d.content === "string" && d.content.trim()) {
        yield { ...base, ts, actor: "user", kind: "prompt", text: d.content };
      } else if (e.type === "assistant.message" && typeof d.content === "string" && d.content.trim()) {
        yield { ...base, ts, actor: "assistant", kind: "response", text: d.content };
      } else if (e.type === "tool.execution_start" && d.toolCallId) {
        started.set(d.toolCallId, { name: d.toolName ?? "unknown", args: d.arguments });
      } else if (e.type === "tool.execution_complete" && d.toolCallId) {
        const s = started.get(d.toolCallId);
        if (!s) continue;
        started.delete(d.toolCallId);
        const isError = d.success === false;
        const result = isError ? d.error?.message ?? d.result?.content : d.result?.content ?? d.result?.detailedContent;
        yield {
          ...base,
          ts,
          actor: "tool",
          kind: "tool_call",
          call: { callId: d.toolCallId, name: s.name, args: s.args, result, isError, ref: { source: "copilot-cli", path: rel, line } },
        };
      }
    }
    // Calls that never completed (aborted turns) are kept without a result.
    for (const [callId, s] of started) {
      yield { ...base, ts: fallbackTs, actor: "tool", kind: "tool_call", call: { callId, name: s.name, args: s.args, isError: false } };
    }
  }
}

async function* events(file: string): AsyncIterable<{ e: CopilotEvent; line: number }> {
  const input = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let line = 0;
  try {
    for await (const text of rl) {
      line++;
      if (!text.trim()) continue;
      try {
        yield { e: JSON.parse(text) as CopilotEvent, line };
      } catch {
        // a torn last line while the CLI is writing
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
}

/**
 * The old root of a repo that has moved: in each path, the first folder below
 * `/home/<user>` named like a repo on disk today. Used if it covers half the paths.
 */
function movedRepoRoot(paths: string[], names: Set<string>): string | undefined {
  if (!names.size) return undefined;
  const votes = new Map<string, number>();
  for (const p of paths) {
    const parts = p.split("/");
    for (let i = 3; i < parts.length; i++) {
      if (!names.has(parts[i]!)) continue;
      const root = parts.slice(0, i + 1).join("/");
      votes.set(root, (votes.get(root) ?? 0) + 1);
      break;
    }
  }
  const [root, n] = [...votes].sort((a, b) => b[1] - a[1])[0] ?? [];
  return root && n! * 2 >= paths.length ? root : undefined;
}

/**
 * Deepest folder shared by most touched paths: the largest group by top three
 * folders (e.g. `/home/me/repo`), if it holds at least half of them.
 */
function sharedDir(paths: string[]): string | undefined {
  const groups = new Map<string, string[]>();
  for (const p of paths) {
    const key = p.split("/").slice(0, 4).join("/");
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const [key, top] = [...groups].sort((a, b) => b[1].length - a[1].length)[0]!;
  if (top.length * 2 < paths.length) return undefined;
  // A path may be the folder itself (`view /home/me/repo`), so never go above the group.
  const dir = commonDir(top);
  return dir && dir.length > key.length ? dir : key.split("/").filter(Boolean).length >= 3 ? key : undefined;
}

/** Deepest folder holding every path, if it is at least three levels down (not `/home/<user>`). */
function commonDir(paths: string[]): string | undefined {
  let common = path.dirname(paths[0]!).split("/");
  for (const p of paths.slice(1)) {
    const parts = path.dirname(p).split("/");
    let i = 0;
    while (i < common.length && common[i] === parts[i]) i++;
    common = common.slice(0, i);
  }
  return common.filter(Boolean).length >= 3 ? common.join("/") : undefined;
}

/** `workspace.yaml` is flat `key: value` lines; only scalar fields are read. */
async function readWorkspaceYaml(file: string): Promise<Record<string, string | undefined>> {
  const text = await fsp.readFile(file, "utf8").catch(() => "");
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/^(\w+):\s*(.+)$/gm)) out[m[1]!] = m[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  return out;
}
