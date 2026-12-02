/**
 * Retrieval: the read surface used by the MCP server, CLI, and web UI.
 * Hybrid GraphRAG = full-text (BM25) + optional vector, then graph expansion.
 */
import type { SearchHit } from "./types.ts";
import { bindFromScore, splitKey, type Bind } from "../patterns/keys.ts";
import { parseNodeId } from "../store/graph-path.ts";
import { SEARCH_TABLES, VECTOR_TABLES, type DigestSession, type RankedRow, type Store } from "../store/index.ts";
import { queryTerms } from "../store/terms.ts";

export type { DigestSession };

/**
 * Most recent enriched sessions, for the rules-file digest / cold-start briefing.
 * Pinned sessions surface first (and are always included) regardless of recency.
 */
export async function recentSessions(store: Store, limit = 12): Promise<DigestSession[]> {
  return store.views.recentSessions(limit);
}

export interface SearchOpts {
  project?: string;
  kind?: string; // table name filter
  tag?: string; // only sessions/documents carrying this tag
  tool?: string; // only tool calls of this kind (shell, read, edit, ...)
  limit?: number;
}

const RRF_K = 60;
/** Below 1 so a keyword hit outranks a vector hit at the same rank (plan/feature-semantic-search-v1.md). */
const VECTOR_WEIGHT = 0.8;
/**
 * Both lists are fused this deep. Fusing only the keyword top `limit` scores its last hit above
 * the best vector-only hit, so meaning-only matches could never enter the results.
 */
const FUSION_DEPTH = 50;

/**
 * Full-text search across sessions, prompts, documents, decisions, commits, and tool calls.
 * BM25 scores from different indexes are not comparable, so tables merge by
 * Reciprocal Rank Fusion; ties keep SEARCH_TABLES order.
 */
export async function search(store: Store, query: string, opts: SearchOpts = {}): Promise<SearchHit[]> {
  const limit = opts.limit ?? 20;
  const project = opts.project ?? undefined;
  if (queryTerms(query).length === 0) return [];

  const kind = opts.tool ? "tool_call" : opts.kind;
  const tables = SEARCH_TABLES.filter((t) => !kind || kind === t);
  const fused: Array<{ hit: RankedRow; rrf: number }> = [];
  for (const table of tables) {
    const rows = (await store.search.text(table, query, { project, tag: opts.tag, tool: opts.tool, limit }))
      .filter((r) => (project ? r.project === project : true));
    // Pinned items get a boost so curated memory floats up.
    rows.forEach((hit, rank) => fused.push({ hit, rrf: (hit.pinned ? 1.3 : 1) / (RRF_K + rank) }));
  }
  return fused
    .sort((a, b) => b.rrf - a.rrf)
    .map((f) => f.hit)
    .slice(0, limit);
}

export type Embedder = (texts: string[]) => Promise<number[][]>;

/**
 * Hybrid search: BM25 (via {@link search}) fused with vector KNN using Reciprocal
 * Rank Fusion. Degrades to pure BM25 when no embedder is supplied, embeddings are
 * absent, or vector indexes aren't defined (any vector error is swallowed).
 */
export async function hybridSearch(
  store: Store,
  query: string,
  opts: SearchOpts = {},
  embed?: Embedder,
): Promise<SearchHit[]> {
  const limit = opts.limit ?? 20;
  const keyword = async (n: number) => (await search(store, query, { ...opts, limit: n })).map((h) => ({ ...h, via: "bm25" as const }));
  // Tag and tool filtering are BM25-only; skip fusion.
  if (!embed || opts.tag || opts.tool) return keyword(limit);

  const depth = Math.max(limit, FUSION_DEPTH);
  const bm = await keyword(depth);
  let qvec: number[] | undefined;
  try {
    qvec = (await embed([query]))[0];
  } catch {
    return bm.slice(0, limit);
  }
  if (!qvec?.length) return bm.slice(0, limit);

  let vhits: RankedRow[];
  try {
    const tables = VECTOR_TABLES.filter((t) => !opts.kind || opts.kind === t);
    const lists = await Promise.all(tables.map((t) => store.search.vector(t, qvec, { limit: depth, project: opts.project })));
    vhits = lists.flat();
  } catch {
    return bm.slice(0, limit); // no vector index / embeddings yet
  }
  // Cosine similarity from one model compares across tables, so the vector hits form one list.
  vhits = vhits.sort((a, b) => b.score - a.score).slice(0, depth);

  // Reciprocal Rank Fusion over the two ranked lists.
  const fused = new Map<string, { hit: SearchHit; rrf: number }>();
  const add = (hit: SearchHit, rank: number, weight: number, via: "bm25" | "vector") => {
    const key = `${hit.type}:${hit.id}`;
    const cur = fused.get(key);
    const inc = weight / (RRF_K + rank);
    if (cur) {
      cur.rrf += inc;
      cur.hit.via = "both";
      cur.hit.snippet ??= hit.snippet;
    } else fused.set(key, { hit: { ...hit, via }, rrf: inc });
  };
  bm.forEach((h, i) => add(h, i, 1, "bm25"));
  vhits.forEach((h, i) => add(h, i, VECTOR_WEIGHT, "vector"));

  return [...fused.values()].sort((a, b) => b.rrf - a.rrf).map((v) => v.hit).slice(0, limit);
}

export interface PatternHit {
  kind: string;
  key: string;
  label: string;
  action?: string;
  score: number;
  support: number;
  symbol?: string;
  scope?: string;
  muted?: boolean;
  pinned?: boolean;
  bind?: Bind;
}

export interface TopPatternOpts {
  limit?: number;
  kind?: string;
  project?: string;
  includeMuted?: boolean;
  /** When a project is set, also fill remaining slots from global (no duplicate body). Default true. */
  fillGlobal?: boolean;
}

function withBind(p: PatternHit): PatternHit {
  return { ...p, bind: bindFromScore(p.score ?? 0) };
}

function capWithPinned(rows: PatternHit[], pinned: PatternHit[], limit: number): PatternHit[] {
  const seen = new Set<string>();
  const out: PatternHit[] = [];
  const push = (r: PatternHit) => {
    if (seen.has(r.key) || out.length >= limit) return;
    seen.add(r.key);
    out.push(withBind(r));
  };
  for (const r of pinned) push(r);
  const rest = [...rows].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  for (const r of rest) push(r);
  return out;
}

function mergeProjectAndGlobal(projectRows: PatternHit[], globalRows: PatternHit[], limit: number): PatternHit[] {
  const bodies = new Set<string>();
  const seen = new Set<string>();
  const out: PatternHit[] = [];
  const order = [
    ...projectRows.filter((p) => p.pinned),
    ...globalRows.filter((p) => p.pinned),
    ...[...projectRows.filter((p) => !p.pinned)].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)),
    ...[...globalRows.filter((p) => !p.pinned)].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)),
  ];
  for (const r of order) {
    if (out.length >= limit) break;
    if (seen.has(r.key)) continue;
    const body = splitKey(r.key).body;
    if (bodies.has(body)) continue;
    seen.add(r.key);
    bodies.add(body);
    out.push(withBind(r));
  }
  return out;
}

/** Top inferred ways-of-working patterns. Pinned rows are unioned into the cap. */
export async function topPatterns(
  store: Store,
  limitOrOpts: number | TopPatternOpts = 20,
  kindArg?: string,
): Promise<PatternHit[]> {
  const opts: TopPatternOpts =
    typeof limitOrOpts === "number" ? { limit: limitOrOpts, kind: kindArg } : limitOrOpts;
  const limit = opts.limit ?? 20;
  const includeMuted = opts.includeMuted === true;
  const fillGlobal = opts.fillGlobal !== false;

  if (opts.project && fillGlobal) {
    const proj = await store.patterns.list({ kind: opts.kind, includeMuted, scope: opts.project });
    const glob = await store.patterns.list({ kind: opts.kind, includeMuted, scope: "*" });
    return mergeProjectAndGlobal(proj, glob, limit);
  }

  const ranked = await store.patterns.list({ kind: opts.kind, includeMuted, scope: opts.project ?? "*" });
  const pinned = ranked.filter((r) => r.pinned);
  return capWithPinned(ranked, pinned, limit);
}

export interface PatternEvidenceItem {
  type: string;
  id: string;
  title: string;
  ts?: string;
  project?: string;
  session?: string;
}

export interface PatternEvidence {
  key: string;
  support: number;
  shown: number;
  items: PatternEvidenceItem[];
}

/** The evidence records (sessions/commits/decisions) behind one pattern. */
export async function patternEvidence(store: Store, key: string): Promise<PatternEvidence> {
  const support = await store.patterns.support(key);
  const rows = await store.patterns.evidence(key);
  if (rows.length === 0) return { key, support, shown: 0, items: [] };
  const items: PatternEvidenceItem[] = rows.map((r) => {
    const ts = r.ts instanceof Date ? r.ts.toISOString() : r.ts ? String(r.ts) : undefined;
    return { ...r, ts };
  });
  const decisionIds = items.filter((i) => i.type === "decision").map((i) => i.id);
  if (decisionIds.length > 0) {
    const links = await store.patterns.decisionSessions(decisionIds);
    const byId = new Map(links.map((l) => [l.did, l]));
    for (const it of items) {
      if (it.type !== "decision") continue;
      const l = byId.get(it.id);
      if (l) {
        it.session = l.session;
        it.project = it.project ?? l.project;
      }
    }
  }
  return { key, support, shown: items.length, items };
}

export interface ResumeBriefing {
  project: string;
  patterns: PatternHit[];
  sessions: unknown;
}

/**
 * Cold-start briefing for a project: patterns first, then recent sessions,
 * files, and open decisions.
 */
export async function resume(store: Store, project: string, limit = 5): Promise<ResumeBriefing> {
  const patterns = await topPatterns(store, { limit: 8, project, fillGlobal: true });
  const sessions = await store.views.resumeSessions(project, limit);
  return { project, patterns, sessions };
}

/** The roll-up profile written by the pattern engine (or null if none yet). */
export async function getProfile(store: Store): Promise<unknown> {
  return store.patterns.profile();
}

export async function getNode(store: Store, id: string): Promise<unknown> {
  return store.views.node(parseNodeId(id));
}

/**
 * Multi-hop traversal: from a node id along an edge path.
 * e.g. graphQuery(store, 'file:xyz', '<-touched<-session')
 */
export async function graphQuery(store: Store, fromId: string, edgePath: string): Promise<unknown[]> {
  return store.graph.traverse(parseNodeId(fromId), edgePath);
}
