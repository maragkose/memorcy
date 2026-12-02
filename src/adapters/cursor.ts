/**
 * Cursor adapter — primary source.
 *
 * Confirmed on-disk layout:
 *   ~/.cursor/projects/<project>/agent-transcripts/<uuid>/<uuid>.jsonl   (primary)
 *   ~/.cursor/chats/<hash>/<uuid>/{store.db,meta.json,prompt_history.json} (deep, ~1.1GB)
 *   ~/.config/Cursor/User/**\/state.vscdb                                 (titles, best effort)
 *   ~/.cursor/projects/<project>/repo.json                               (project->repo)
 *
 * A transcript gives the conversation text. The chat database with the same
 * uuid gives every tool call with its result (`cursor/chatdb.ts`), and it is
 * the only source for chats that have no transcript. state.vscdb is not read.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { projectSkipped, type Config } from "../core/config.ts";
import { fileUrlPath, projectSlug } from "../core/repos.ts";
import type { RawEvent, SessionRef, Actor, EventRef } from "../core/types.ts";
import { readLiveSqlite } from "../core/sqlite.ts";
import { messageText, readChatHistory, type ChatHistory } from "./cursor/chatdb.ts";
import type { Disposable, SourceAdapter } from "./types.ts";
import { log } from "../core/log.ts";

interface TranscriptLine {
  role?: string;
  message?: {
    content?: Array<{
      type?: string;
      text?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>;
  };
  // tool events may carry other shapes; kept in `raw`.
  [k: string]: unknown;
}

export class CursorAdapter implements SourceAdapter {
  readonly id = "cursor";
  private readonly projectsDir: string;
  private readonly chatsDir: string;
  /** Workspace project of transcript-less chats, by database path and mtime. */
  private readonly chatProjects = new Map<string, { mtimeMs: number; project: string }>();

  constructor(private readonly cfg: Config) {
    this.projectsDir = path.join(cfg.sources.cursorHome, "projects");
    this.chatsDir = path.join(cfg.sources.cursorHome, "chats");
  }

  async *discover(): AsyncIterable<SessionRef> {
    const chats = await this.chatIndex();
    const transcripts = await this.transcriptIndex();
    for (const [sid, t] of transcripts) {
      const chatDb = chats.get(sid);
      yield {
        tool: this.id,
        project: t.project,
        sessionId: sid,
        sourcePath: t.file,
        startedAt: t.stat.birthtime.toISOString(),
        mtime: await newestMtime([t.file, ...(chatDb ? [chatDb, `${chatDb}-wal`] : [])]),
        ...(chatDb ? { sidecars: { chatDb } } : {}),
      };
    }
    for (const [sid, chatDb] of chats) {
      if (transcripts.has(sid)) continue;
      const ref = await this.chatOnlySession(sid, chatDb);
      if (ref && !projectSkipped(ref.project, this.cfg.cursor.skipPrefixes)) yield ref;
    }
  }

  /**
   * uuid -> transcript. A chat moved between workspaces leaves a transcript in
   * each project folder under the same uuid; the most recently written one wins.
   */
  private async transcriptIndex(): Promise<Map<string, { project: string; file: string; stat: fs.Stats }>> {
    const out = new Map<string, { project: string; file: string; stat: fs.Stats }>();
    let projects: string[] = [];
    try {
      projects = await fsp.readdir(this.projectsDir);
    } catch {
      log.warn(`no cursor projects dir at ${this.projectsDir}`);
    }
    for (const project of projects) {
      if (projectSkipped(project, this.cfg.cursor.skipPrefixes)) continue;
      const tdir = path.join(this.projectsDir, project, "agent-transcripts");
      for (const sid of await fsp.readdir(tdir).catch(() => [] as string[])) {
        const file = path.join(tdir, sid, `${sid}.jsonl`);
        const stat = await fsp.stat(file).catch(() => undefined);
        if (!stat?.isFile()) continue;
        const prev = out.get(sid);
        if (prev && (prev.stat.mtimeMs > stat.mtimeMs || (prev.stat.mtimeMs === stat.mtimeMs && prev.stat.size >= stat.size))) continue;
        out.set(sid, { project, file, stat });
      }
    }
    return out;
  }

  /** uuid -> store.db path for every chat database. */
  private async chatIndex(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const hash of await fsp.readdir(this.chatsDir).catch(() => [] as string[])) {
      for (const sid of await fsp.readdir(path.join(this.chatsDir, hash)).catch(() => [] as string[])) {
        const db = path.join(this.chatsDir, hash, sid, "store.db");
        if (fs.existsSync(db)) out.set(sid, db);
      }
    }
    return out;
  }

  private async chatOnlySession(sid: string, chatDb: string): Promise<SessionRef | null> {
    const meta = await readJson(path.join(path.dirname(chatDb), "meta.json"));
    const stat = await fsp.stat(chatDb).catch(() => null);
    if (!stat) return null;
    let project = typeof meta.cwd === "string" ? projectSlug(meta.cwd) : undefined;
    if (!project) {
      const cached = this.chatProjects.get(chatDb);
      if (cached && cached.mtimeMs === stat.mtimeMs) project = cached.project;
      else {
        const hist = await this.history(chatDb).catch(() => null);
        project = hist?.workspace ? projectSlug(fileUrlPath(hist.workspace)) : "unknown";
        this.chatProjects.set(chatDb, { mtimeMs: stat.mtimeMs, project });
      }
    }
    const created = typeof meta.createdAtMs === "number" ? new Date(meta.createdAtMs).toISOString() : stat.birthtime.toISOString();
    return {
      tool: this.id,
      project,
      sessionId: sid,
      sourcePath: chatDb,
      startedAt: created,
      ...(typeof meta.title === "string" && meta.title ? { title: meta.title } : {}),
      mtime: await newestMtime([chatDb, `${chatDb}-wal`, path.join(path.dirname(chatDb), "meta.json")]),
      sidecars: { chatDb },
    };
  }

  private async history(chatDb: string): Promise<ChatHistory> {
    const tmpDir = path.join(this.cfg.dataDir, "tmp");
    await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    return readLiveSqlite(chatDb, path.join(tmpDir, `chat-${process.pid}-${path.basename(path.dirname(chatDb))}.db`), readChatHistory);
  }

  async *read(session: SessionRef): AsyncIterable<RawEvent> {
    const chatDb = session.sidecars?.chatDb;
    let hist: ChatHistory | null = null;
    if (chatDb) {
      try {
        hist = await this.history(chatDb);
      } catch (err) {
        log.warn(`cursor: cannot read chat database ${chatDb}; using the transcript only`, err);
      }
    }
    const base = { tool: this.id, project: session.project, sessionId: session.sessionId };
    const fallbackTs = session.startedAt ?? new Date().toISOString();
    if (session.sourcePath.endsWith(".jsonl")) {
      // With the database read, its tool calls supply commands; the transcript's would double them.
      yield* this.readTranscript(session, !hist || hist.toolCalls.length === 0);
    } else if (hist) {
      for (const m of hist.messages) {
        const text = messageText(m);
        if (!text) continue;
        const actor: Actor = m.role === "assistant" ? "assistant" : "user";
        yield { ...base, ts: m.ts ? new Date(m.ts).toISOString() : fallbackTs, actor, kind: actor === "assistant" ? "response" : "prompt", text, refs: extractRefs(text) };
      }
    }
    if (!hist || !chatDb) return;
    const rel = path.relative(this.chatsDir, chatDb).split(path.sep).join("/");
    for (const c of hist.toolCalls) {
      yield {
        ...base,
        ts: c.ts ? new Date(c.ts).toISOString() : fallbackTs,
        actor: "tool",
        kind: "tool_call",
        call: { callId: c.callId, name: c.name, args: c.args, result: c.result, isError: c.isError, ref: { source: "cursor-chats", path: rel, blob: c.blob } },
      };
    }
  }

  private async *readTranscript(session: SessionRef, withCommands: boolean): AsyncIterable<RawEvent> {
    const stream = fs.createReadStream(session.sourcePath, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let seq = 0;
    for await (const line of rl) {
      if (!line.trim()) continue;
      let obj: TranscriptLine;
      try {
        obj = JSON.parse(line);
      } catch {
        continue; // skip malformed lines
      }
      const text = extractText(obj);
      const actor = normalizeActor(obj.role);
      const ts = session.startedAt ?? new Date().toISOString();
      if (text) {
        yield {
          tool: this.id,
          project: session.project,
          sessionId: session.sessionId,
          ts,
          actor,
          kind: actor === "assistant" ? "response" : "prompt",
          text,
          refs: extractRefs(text),
          raw: obj,
        };
      }
      for (const cmd of withCommands ? extractCommands(obj) : []) {
        yield {
          tool: this.id,
          project: session.project,
          sessionId: session.sessionId,
          ts,
          actor: "tool",
          kind: "command",
          text: cmd,
          refs: [{ kind: "command", value: cmd }],
          raw: obj,
        };
      }
      seq++;
    }
    log.debug(`read ${seq} events from ${session.sessionId}`);
  }

  /** Live capture: watch the transcripts tree and emit on file change. */
  watch(onEvent: (e: RawEvent) => void): Disposable {
    // TODO(phase 2): debounce fs.watch on this.projectsDir, tail changed .jsonl,
    // and emit only new lines. For now a no-op placeholder wired to the interface.
    log.info("cursor.watch(): live capture not yet implemented (phase 2)");
    void onEvent;
    return { dispose() {} };
  }
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function newestMtime(files: string[]): Promise<string> {
  let newest = 0;
  for (const f of files) {
    const st = await fsp.stat(f).catch(() => null);
    if (st && st.mtimeMs > newest) newest = st.mtimeMs;
  }
  return new Date(newest || Date.now()).toISOString();
}

function normalizeActor(role?: string): Actor {
  switch (role) {
    case "assistant":
      return "assistant";
    case "system":
      return "system";
    case "tool":
      return "tool";
    default:
      return "user";
  }
}

function extractText(obj: TranscriptLine): string {
  const parts = obj.message?.content ?? [];
  const text = parts
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("\n")
    .trim();
  // Strip Cursor's <user_query> wrapper tags.
  return text.replace(/<\/?user_query>/g, "").trim();
}

const SHELL_TOOLS = new Set(["Shell", "Bash", "run_terminal_cmd", "shell", "bash"]);
const seenUnknownTools = new Set<string>();

function commandFromInput(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const k of ["command", "cmd", "script"]) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

/** Shell tool payloads become `kind: "command"`. Other tool names are logged once. */
function extractCommands(obj: TranscriptLine): string[] {
  const parts = obj.message?.content ?? [];
  const out: string[] = [];
  for (const p of parts) {
    if (p?.type !== "tool_use" || !p.name) continue;
    if (!SHELL_TOOLS.has(p.name)) {
      if (!seenUnknownTools.has(p.name)) {
        seenUnknownTools.add(p.name);
        log.debug(`cursor: unrecognized tool name ${p.name}`);
      }
      continue;
    }
    const cmd = commandFromInput(p.input);
    if (cmd) out.push(cmd);
  }
  return out;
}

/** Cheap deterministic ref extraction (paths). Real extraction improves in phase 1. */
function extractRefs(text?: string): EventRef[] {
  if (!text) return [];
  const refs: EventRef[] = [];
  const fileRe = /(?:^|\s)([\w./-]+\.(?:ts|tsx|js|cpp|h|hpp|py|md|json|robot|sh))\b/g;
  for (const m of text.matchAll(fileRe)) {
    if (m[1]) refs.push({ kind: "file", value: m[1] });
  }
  return refs;
}
