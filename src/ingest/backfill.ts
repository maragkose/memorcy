/**
 * Ingestion: turn adapter sessions into graph nodes/edges.
 *
 * - `writeSession` is the idempotent unit of work: it clears a session's prior
 *   prompts/edges and re-reads the transcript, so running it again (or on a
 *   grown transcript) converges instead of duplicating.
 * - `backfill` processes every discovered session (one-shot / full rebuild).
 * - `syncChanged` processes only new or modified sessions (daemon-driven,
 *   compares on-disk mtime to the stored source_mtime).
 */
import type { Config } from "../core/config.ts";
import type { SourceAdapter } from "../adapters/types.ts";
import type { EnrichmentProvider } from "../enrichment/types.ts";
import type { Actor, SessionForSummary, SessionRef } from "../core/types.ts";
import type { Store } from "../store/index.ts";
import type { ToolCallInput } from "../store/types.ts";
import { failureLines, interpretTool, toolCallRow } from "./tools.ts";
import { commandText, scrubSecrets, sessionKey } from "../core/graph.ts";
import { enrichSession } from "../enrichment/run.ts";
import { log } from "../core/log.ts";

export interface BackfillStats {
  sessions: number;
  events: number;
}

export interface SyncStats {
  scanned: number;
  updated: number;
  events: number;
}

/**
 * Ingest a single session idempotently. Returns the number of events read.
 * If `provider` is given the session is enriched inline and marked 'ready';
 * otherwise it is left 'raw' for the live subscriber.
 */
export async function writeSession(
  store: Store,
  adapter: SourceAdapter,
  session: SessionRef,
  provider?: EnrichmentProvider,
  opts: { resultBytes?: number; failures?: boolean } = {},
): Promise<number> {
  await store.sessions.upsertProject(session.project);
  const key = await store.sessions.upsert({
    tool: session.tool,
    sessionId: session.sessionId,
    project: session.project,
    title: session.title,
    startedAt: session.startedAt,
    mtime: session.mtime,
  });

  // Idempotent: drop prior content before re-reading the (possibly grown) file.
  await store.sessions.clearContent(key);

  const prompts: SessionForSummary["prompts"] = [];
  const files = new Set<string>();
  const commands: string[] = [];
  const calls: ToolCallInput[] = [];
  const touched = new Set<string>();
  let events = 0;
  for await (const e of adapter.read(session)) {
    if (e.kind === "tool_call" && e.call) {
      const { row, meaning } = toolCallRow(e.call, calls.length, e.ts || undefined, opts.resultBytes ?? 8192);
      calls.push(row);
      const cmd = meaning.command ? commandText(meaning.command) : "";
      if (cmd) {
        await store.sessions.addCommand(key, cmd);
        commands.push(meaning.command!);
      }
      if (!e.call.isError) {
        for (const f of meaning.files) {
          if (touched.has(`${f.op}\0${f.path}`)) continue;
          touched.add(`${f.op}\0${f.path}`);
          await store.sessions.touchFile(key, f.path, f.op);
          files.add(f.path);
        }
      }
      events++;
      continue;
    }
    if (e.kind === "prompt" || e.kind === "response") {
      const text = scrubSecrets(e.text ?? "");
      await store.sessions.addPrompt(key, { role: e.actor, text, ts: e.ts || undefined });
      if (text) prompts.push({ actor: (e.actor as Actor) ?? "user", text });
    }
    if (e.kind === "command" && e.text) {
      const cmd = commandText(e.text);
      if (cmd) await store.sessions.addCommand(key, cmd);
      commands.push(e.text);
    }
    for (const ref of e.refs ?? []) {
      if (ref.kind === "file") {
        await store.sessions.touchFile(key, ref.value, e.kind);
        files.add(ref.value);
      }
    }
    events++;
  }
  await store.toolCalls.replace(key, calls);

  if (provider) {
    await store.sessions.setStatus(key, "enriching");
    const input: SessionForSummary = {
      sessionId: session.sessionId,
      title: session.title,
      project: session.project,
      prompts,
      files: [...files],
      commands,
      ...(opts.failures ? { failures: failureLines(calls) } : {}),
    };
    await enrichSession(store, provider, key, input);
  } else {
    await store.sessions.setStatus(key, "raw");
  }

  return events;
}

/** Batch-ingest every session an adapter can discover (full rebuild). */
export async function backfill(
  store: Store,
  cfg: Config,
  adapter: SourceAdapter,
  provider?: EnrichmentProvider,
): Promise<BackfillStats> {
  const stats: BackfillStats = { sessions: 0, events: 0 };
  for await (const session of adapter.discover()) {
    stats.events += await writeSession(store, adapter, session, provider, { resultBytes: cfg.ingest.resultBytes, failures: cfg.patterns.tools });
    stats.sessions++;
    if (stats.sessions % 25 === 0) log.info(`backfilled ${stats.sessions} sessions...`);
  }
  log.info(`backfill done: ${stats.sessions} sessions, ${stats.events} events`);
  return stats;
}

/**
 * Fill `ran` edges from transcripts without touching prompts, decisions, or status.
 * A full `backfill --no-enrich` would mark every session raw and drop enrichment.
 */
export async function ingestCommandsOnly(
  store: Store,
  adapter: SourceAdapter,
): Promise<{ sessions: number; commands: number }> {
  let sessions = 0;
  let commands = 0;
  for await (const session of adapter.discover()) {
    const key = sessionKey(session.tool, session.sessionId);
    if (!(await store.sessions.exists(key))) continue;
    await store.sessions.clearCommands(key);
    let n = 0;
    for await (const e of adapter.read(session)) {
      const raw = e.kind === "command" ? e.text : e.kind === "tool_call" && e.call ? interpretTool(e.call.name, e.call.args).command : undefined;
      if (!raw) continue;
      const cmd = commandText(raw);
      if (cmd) await store.sessions.addCommand(key, cmd);
      n++;
    }
    sessions++;
    commands += n;
    if (sessions % 25 === 0) log.info(`commands ingest ${sessions} sessions, ${commands} commands...`);
  }
  log.info(`commands ingest done: ${commands} commands across ${sessions} sessions`);
  return { sessions, commands };
}

/**
 * Ingest only sessions that are new or whose transcript changed since last seen.
 * Cheap enough to run on a short daemon interval.
 */
export async function syncChanged(
  store: Store,
  cfg: Config,
  adapter: SourceAdapter,
  provider?: EnrichmentProvider,
): Promise<SyncStats> {
  const seen = await store.sessions.mtimes();
  const stats: SyncStats = { scanned: 0, updated: 0, events: 0 };
  for await (const session of adapter.discover()) {
    stats.scanned++;
    const prev = seen.get(sessionKey(session.tool, session.sessionId));
    const changed = prev === undefined || !session.mtime || !prev || new Date(session.mtime) > new Date(prev);
    if (!changed) continue;
    stats.events += await writeSession(store, adapter, session, provider, { resultBytes: cfg.ingest.resultBytes, failures: cfg.patterns.tools });
    stats.updated++;
  }
  if (stats.updated > 0) log.info(`sync: ${stats.updated}/${stats.scanned} sessions updated (${stats.events} events)`);
  return stats;
}
