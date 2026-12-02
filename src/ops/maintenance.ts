/**
 * Maintenance & curation ops used by the CLI:
 *  - doctor : health snapshot (counts, stale docs, config)
 *  - prune  : drop documents whose source file no longer exists (+ their edges)
 *  - backup : dump the whole database in the store's native format
 *  - restore: load a previous dump
 *  - resolveTopHit : map a search query -> a single record (for pin/tag)
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { projectSkipped, SESSION_ADAPTERS, type Config } from "../core/config.ts";
import { STUB_ADAPTERS } from "../adapters/registry.ts";
import { search } from "../core/queries.ts";
import { sessionKey } from "../core/graph.ts";
import { log } from "../core/log.ts";
import { SEARCH_TABLES, type NodeRef, type Store } from "../store/index.ts";

const NODE_TABLES = ["project", "repo", "file", "document", "command", "prompt", "decision", "person", "tool_call", "session"];

export interface DoctorReport {
  db: string;
  counts: Record<string, number>;
  staleDocuments: number;
  adapters: AdapterStatus[];
  /** Rows with a current vector per table, for the configured model. */
  embeddings: Array<{ table: string; embedded: number; rows: number }>;
  config: { notesRoots: string[]; filesRoots: string[]; filesIntervalMs: number; enrich: string; embed: string; mdc: string };
}

export interface AdapterStatus {
  id: string;
  state: "on" | "off" | "stub";
  sessions: number;
}

/** Each session adapter with its `MEM_INGEST_SOURCES` state and stored session count. */
export async function adapterStatus(store: Store, cfg: Config): Promise<AdapterStatus[]> {
  const counts = new Map<string, number>();
  for (const s of await store.sessions.list()) counts.set(s.tool, (counts.get(s.tool) ?? 0) + 1);
  return SESSION_ADAPTERS.map((id) => ({
    id,
    state: STUB_ADAPTERS.has(id) ? "stub" : cfg.ingest.sources.includes(id) ? "on" : "off",
    sessions: counts.get(id) ?? 0,
  }));
}

async function count(store: Store, table: string): Promise<number> {
  try {
    return await store.maintenance.count(table);
  } catch {
    return 0;
  }
}

export async function doctor(store: Store, cfg: Config): Promise<DoctorReport> {
  const counts: Record<string, number> = {};
  for (const t of NODE_TABLES) counts[t] = await count(store, t);

  let stale = 0;
  for (const p of await store.documents.paths()) if (p && !fs.existsSync(p)) stale++;

  return {
    db: store.location,
    counts,
    staleDocuments: stale,
    adapters: await adapterStatus(store, cfg),
    embeddings: await store.embeddings.coverage(),
    config: {
      notesRoots: cfg.notes.roots,
      filesRoots: cfg.files.roots,
      filesIntervalMs: cfg.files.intervalMs,
      enrich: cfg.enrich,
      embed: store.embeddings.model ? `${cfg.embed} (${store.embeddings.model})` : cfg.embed,
      mdc: [cfg.mdc.enabled && cfg.mdc.path, cfg.mdc.claude.enabled && cfg.mdc.claude.path, cfg.mdc.grok.enabled && cfg.mdc.grok.path].filter(Boolean).join(", ") || "(disabled)",
    },
  };
}

export interface PruneSessionsResult {
  prefixes: string[];
  sessions: number;
  projects: number;
  files: number;
}

/**
 * Drop sessions whose project slug matches a skip prefix, the matching project
 * nodes, and file nodes that no remaining session or commit still points at.
 */
export async function pruneSessions(store: Store, prefixes: string[]): Promise<PruneSessionsResult> {
  const use = prefixes.filter((p) => p.length >= 3);
  if (use.length === 0) return { prefixes: [], sessions: 0, projects: 0, files: 0 };

  let removedSessions = 0;
  for (const s of await store.sessions.list()) {
    if (!s.project || !projectSkipped(s.project, use)) continue;
    await store.sessions.delete(sessionKey(s.tool, s.externalId));
    removedSessions++;
  }

  const slugs = (await store.sessions.projectSlugs()).filter((slug) => projectSkipped(slug, use));
  if (slugs.length > 0) await store.sessions.deleteProjects(slugs);

  const files = await deleteUnreferencedFiles(store);
  return { prefixes: use, sessions: removedSessions, projects: slugs.length, files };
}

/** Drop every stored session of one adapter, e.g. after turning it off in `MEM_INGEST_SOURCES`. */
export async function pruneToolSessions(store: Store, tool: string): Promise<{ sessions: number; files: number }> {
  let sessions = 0;
  for (const s of await store.sessions.list()) {
    if (s.tool !== tool) continue;
    await store.sessions.delete(sessionKey(s.tool, s.externalId));
    sessions++;
  }
  return { sessions, files: sessions ? await deleteUnreferencedFiles(store) : 0 };
}

/** Files left with no session `touched`, commit `changed`, or note `mentions` edge. */
async function deleteUnreferencedFiles(store: Store): Promise<number> {
  let files: string[];
  let keep: Set<string>;
  try {
    files = await store.sessions.filePaths();
    keep = new Set(await store.sessions.referencedFilePaths());
  } catch (err) {
    log.warn("skip orphan file cleanup after session prune", err);
    return 0;
  }
  const gone = files.filter((p) => !keep.has(p));
  await store.sessions.deleteFiles(gone);
  return gone.length;
}

/** Remove documents whose file vanished on disk, plus their `about` edges. */
export async function prune(store: Store): Promise<{ removedDocuments: number }> {
  const gone = (await store.documents.paths()).filter((p) => p && !fs.existsSync(p));
  if (gone.length === 0) return { removedDocuments: 0 };
  await store.documents.deleteByPaths(gone);
  await store.backlog.markMissingBySource("document", gone);
  return { removedDocuments: gone.length };
}

/** Full dump in the store's native format. */
export async function backup(store: Store, cfg: Config, file?: string): Promise<string> {
  const dir = path.join(cfg.dataDir, "backups");
  await fsp.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = file ?? path.join(dir, `memorcy-${stamp}${store.maintenance.backupExt}`);
  await store.maintenance.backup(target);
  return target;
}

export async function restore(store: Store, file: string): Promise<void> {
  await store.maintenance.restore(file);
}

const BASELINE_TABLES = [...NODE_TABLES, "backlog_item", "commit", "pattern", "pattern_pref", "profile"];
const BASELINE_EDGES = ["about", "contains", "touched", "decided", "changed", "mentions", "links", "evidence", "ran"];

export interface GoldenQuery {
  query: string;
  project?: string;
}

/** Parse the golden query file: one query per line, optional "@<project> " prefix, # comments. */
export function parseGoldenQueries(text: string): GoldenQuery[] {
  const out: GoldenQuery[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^@(\S+)\s+(.+)$/.exec(line);
    out.push(m ? { project: m[1], query: m[2]! } : { query: line });
  }
  return out;
}

type BaselineHit = { type: string; id: string; title: string };

export interface Baseline {
  captured_at: string;
  store: string;
  counts: Record<string, number>;
  edges: Record<string, number>;
  curated: Record<string, number>;
  queries: Array<GoldenQuery & { merged: BaselineHit[]; per_table: Record<string, BaselineHit[]> }>;
}

/**
 * Snapshot counts, curated fields, and golden-query results so a storage migration
 * can be checked against what the current engine returns. Per-table lists are
 * the engine-comparable signal; merged lists depend on cross-table score mixing.
 */
export async function captureBaseline(store: Store, queries: GoldenQuery[], limit = 10): Promise<Baseline> {
  const counts: Record<string, number> = {};
  for (const t of BASELINE_TABLES) counts[t] = await count(store, t);
  const edges: Record<string, number> = {};
  for (const e of BASELINE_EDGES) edges[e] = await count(store, e);

  const { backlog_claimed, ...pinsAndTags } = await store.maintenance.curated();
  const curated: Record<string, number> = { ...pinsAndTags };
  for (const [status, c] of Object.entries(await store.backlog.countByStatus())) curated[`backlog_${status}`] = c;
  curated.backlog_claimed = backlog_claimed;

  const slim = (h: { type: string; id: string; title: string }): BaselineHit => ({
    type: h.type,
    id: h.id,
    title: String(h.title ?? "").slice(0, 120),
  });
  const out: Baseline["queries"] = [];
  for (const g of queries) {
    const merged = (await search(store, g.query, { project: g.project, limit })).map(slim);
    const per_table: Record<string, BaselineHit[]> = {};
    for (const kind of SEARCH_TABLES) {
      per_table[kind] = (await search(store, g.query, { project: g.project, kind, limit })).map(slim);
    }
    out.push({ ...g, merged, per_table });
  }
  return { captured_at: new Date().toISOString(), store: store.kind, counts, edges, curated, queries: out };
}

/** Resolve a free-text query to the single best session/document record. */
export async function resolveTopHit(
  store: Store,
  query: string,
): Promise<{ ref: NodeRef; id: string; type: string; title: string } | null> {
  const hits = (await search(store, query, { limit: 5 })).filter((h) => h.type === "session" || h.type === "document");
  const top = hits[0];
  if (!top) return null;
  return { ref: { table: top.type, id: top.id }, id: top.id, type: top.type, title: top.title };
}
