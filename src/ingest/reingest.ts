/**
 * Re-ingest sessions from the archive, including ones deleted at the source,
 * and read a tool call's full result back from where it came from.
 * The session's archived files are written to a temp tree laid out like the
 * tool's own directories, and the normal adapter reads them from there, so
 * archived and live sessions go through the same parser.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { Config } from "../core/config.ts";
import type { SessionRef } from "../core/types.ts";
import type { Store } from "../store/index.ts";
import type { SourceAdapter } from "../adapters/types.ts";
import { getAdapter } from "../adapters/registry.ts";
import { ArchiveReader, openArchive } from "../archive/index.ts";
import type { Located } from "../archive/read.ts";
import { archiveSources } from "../archive/sources.ts";
import { writeSession } from "./backfill.ts";
import { resultText } from "./tools.ts";
import { scrubSecrets } from "../core/graph.ts";

/** Where each archive source sits inside an adapter's root, as `<adapter dir>/<sub dir>`. */
const LAYOUT: Record<string, string> = {
  "cursor-projects": "cursor/projects",
  "cursor-chats": "cursor/chats",
  "copilot-cli": "copilot",
  "vscode-copilot": "vscode",
  claude: "claude",
  grok: "grok",
};
const ARCHIVED_TOOLS = new Set(["cursor", "copilot", "vscode-copilot", "claude", "grok"]);

export interface ReingestResult {
  key: string;
  from: "live" | "archive";
  events: number;
  files?: number;
}

function splitKey(key: string): { tool: string; sessionId: string } {
  const i = key.indexOf("::");
  if (i < 0) throw new Error(`not a session key: ${key} (expected <tool>::<id>)`);
  return { tool: key.slice(0, i), sessionId: key.slice(i + 2) };
}

async function find(adapter: SourceAdapter, sessionId: string): Promise<SessionRef | null> {
  for await (const s of adapter.discover()) if (s.sessionId === sessionId) return s;
  return null;
}

/** The session's archived files, plus the VS Code `workspace.json` its project comes from. */
async function sessionFiles(reader: ArchiveReader, key: string, at: Date | undefined, home?: string): Promise<Located[]> {
  const keyOf = new Map(archiveSources(home).map((s) => [s.id, s.sessionKey]));
  const found = await reader.select((f) => f.s in LAYOUT && keyOf.get(f.s)?.(f.p) === key, { at });
  for (const { entry } of [...found]) {
    const p = entry.p.split("/");
    if (entry.s !== "vscode-copilot" || p[0] !== "workspaceStorage") continue;
    const ws = await reader.findFile(entry.s, `workspaceStorage/${p[1]}/workspace.json`, at);
    if (ws) found.push(ws);
  }
  return found;
}

type SessionSource = { adapter: SourceAdapter; ref: SessionRef; from: "live" | "archive"; files?: number };

/** The live session, if the tool still has it. */
async function liveSession(cfg: Config, key: string): Promise<SessionSource | null> {
  const { tool, sessionId } = splitKey(key);
  const adapter = getAdapter(cfg, tool);
  if (!adapter) throw new Error(`unknown adapter: ${tool}`);
  const ref = await find(adapter, sessionId);
  return ref ? { adapter, ref, from: "live" } : null;
}

/** Run `fn` on the session as archived at or before `at`, read from a temp copy removed afterwards. */
async function withArchivedSession<T>(cfg: Config, key: string, at: Date | undefined, home: string | undefined, fn: (s: SessionSource) => Promise<T>): Promise<T> {
  const { tool, sessionId } = splitKey(key);
  if (!getAdapter(cfg, tool)) throw new Error(`unknown adapter: ${tool}`);
  const reader = new ArchiveReader(openArchive(cfg));
  const files = await sessionFiles(reader, key, at, home);
  if (files.length === 0) throw new Error(`${key} is not in the archive${at ? ` at ${at.toISOString()}` : ""}`);
  const tmp = path.join(cfg.dataDir, "tmp", `reingest-${process.pid}-${Date.now()}`);
  try {
    for (const { entry } of files) await reader.materialize(entry, path.join(tmp, LAYOUT[entry.s]!, ...entry.p.split("/")));
    const sources = { ...cfg.sources, cursorHome: path.join(tmp, "cursor"), copilotHome: path.join(tmp, "copilot"), vscodeUser: path.join(tmp, "vscode"), claudeHome: path.join(tmp, "claude"), grokHome: path.join(tmp, "grok") };
    const adapter = getAdapter({ ...cfg, sources }, tool)!;
    const ref = await find(adapter, sessionId);
    if (!ref) throw new Error(`${key}: archived files found, but the ${tool} adapter reads no session from them`);
    return await fn({ adapter, ref, from: "archive", files: files.length });
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Re-ingest one session. Live files win unless `at` asks for an older state
 * or the session is gone at the source; then it is read from the archive.
 */
export async function reingestSession(
  store: Store,
  cfg: Config,
  key: string,
  opts: { at?: Date; archiveOnly?: boolean; home?: string } = {},
): Promise<ReingestResult> {
  const write = async (s: SessionSource): Promise<ReingestResult> => ({
    key,
    from: s.from,
    events: await writeSession(store, s.adapter, s.ref, undefined, { resultBytes: cfg.ingest.resultBytes, failures: cfg.patterns.tools }),
    ...(s.files ? { files: s.files } : {}),
  });
  const live = opts.at || opts.archiveOnly ? null : await liveSession(cfg, key);
  return live ? write(live) : withArchivedSession(cfg, key, opts.at, opts.home, write);
}

async function findCall(s: SessionSource, callId: string): Promise<{ result: string; isError: boolean } | null> {
  for await (const e of s.adapter.read(s.ref)) {
    if (e.kind === "tool_call" && e.call?.callId === callId) return { result: resultText(e.call.result), isError: e.call.isError };
  }
  return null;
}

/**
 * The full, scrubbed result of a stored tool call (`<tool>::<session>::<call>`),
 * read again from the live files or, failing that, the archive.
 */
export async function toolCallResult(
  cfg: Config,
  id: string,
  opts: { home?: string } = {},
): Promise<{ result: string; isError: boolean; from: "live" | "archive" } | null> {
  const [tool, sessionId] = id.split("::");
  const callId = id.slice(`${tool}::${sessionId}::`.length);
  const key = `${tool}::${sessionId}`;
  const scrubbed = (c: { result: string; isError: boolean } | null, from: "live" | "archive") =>
    c ? { result: scrubSecrets(c.result), isError: c.isError, from } : null;
  const live = await liveSession(cfg, key);
  const found = live ? scrubbed(await findCall(live, callId), "live") : null;
  if (found) return found;
  try {
    return await withArchivedSession(cfg, key, undefined, opts.home, async (s) => scrubbed(await findCall(s, callId), "archive"));
  } catch (err) {
    if (/is not in the archive/.test((err as Error).message)) return null;
    throw err;
  }
}

/** Sessions gone at the source but still archived. Ones already stored are skipped unless `force`. */
export async function reingestDeleted(
  store: Store,
  cfg: Config,
  opts: { force?: boolean; home?: string } = {},
): Promise<{ done: ReingestResult[]; skipped: number; failed: Array<{ key: string; error: string }> }> {
  const done: ReingestResult[] = [];
  const failed: Array<{ key: string; error: string }> = [];
  let skipped = 0;
  for (const key of await store.archive.deletedSessions()) {
    if (!ARCHIVED_TOOLS.has(splitKey(key).tool)) continue;
    if (!opts.force && (await store.sessions.exists(key))) {
      skipped++;
      continue;
    }
    try {
      done.push(await reingestSession(store, cfg, key, { archiveOnly: true, home: opts.home }));
    } catch (err) {
      failed.push({ key, error: (err as Error).message });
    }
  }
  return { done, skipped, failed };
}
