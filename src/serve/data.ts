/**
 * Read models for the visualization UI. Kept deliberately query-light: we pull a
 * couple of base result sets and shape graph / timeline / stats in JS, so the
 * store only has to answer plain reads.
 */
import path from "node:path";
import { docIdentity, statusFromDoc, type BacklogItem, type BacklogKind, type BacklogStatus } from "../core/backlog.ts";
import { ingestSettings } from "../core/config.ts";
import { canonicalRepo } from "../core/repos.ts";
import { hybridSearch, topPatterns, getProfile, patternEvidence, type Embedder, type PatternHit } from "../core/queries.ts";
import type { SearchHit } from "../core/types.ts";
import type { Store } from "../store/index.ts";

export interface SessionLite {
  id: string; // meta id, e.g. "cursor::<uuid>"
  title?: string;
  project?: string;
  started_at?: string;
  status?: string;
  files: number;
}

interface TouchRow {
  s: string;
  path: string | null;
}

async function fetchSessions(store: Store): Promise<SessionLite[]> {
  return (await store.views.sessions()).map((r) => ({ ...r, files: 0 }));
}

async function fetchTouched(store: Store): Promise<TouchRow[]> {
  return (await store.views.touched()).filter((r) => r.path);
}

export interface GraphNode {
  id: string;
  type: "session" | "file" | "project";
  label: string;
  project?: string;
  ts?: string;
  status?: string;
  val: number; // node size weight (degree-based)
}
export interface GraphLink {
  source: string;
  target: string;
  kind: "touched" | "about";
}
export interface GraphData {
  nodes: GraphNode[];
  links: GraphLink[];
}

/** Sessions + files + projects with touched/about edges. Prompts are excluded
 *  (too many); they surface in the per-session drill-down.
 *
 *  File nodes are trimmed to reduce the render load / hairball:
 *   - `minFileDegree` (default 2) drops single-session "leaf" files (~42% of files)
 *     that add a node+edge but no cross-session structure.
 *   - `maxFileDegree` (optional) drops mega-hub files (e.g. a SKILL.md touched by
 *     hundreds of sessions) that dominate the layout; omitted = no cap.
 *  Sessions and projects are never dropped. */
export async function graphData(
  store: Store,
  opts: { project?: string; minFileDegree?: number; maxFileDegree?: number } = {},
): Promise<GraphData> {
  const minFileDegree = Math.max(1, opts.minFileDegree ?? 2);
  const maxFileDegree = opts.maxFileDegree;
  const [sessions, touched] = await Promise.all([fetchSessions(store), fetchTouched(store)]);
  const keep = opts.project ? sessions.filter((s) => s.project === opts.project) : sessions;
  const sessionIds = new Set(keep.map((s) => s.id));

  // Pass 1: file degree over kept sessions, so we can drop leaves/hubs before emitting.
  const fileDegree = new Map<string, number>();
  for (const t of touched) {
    if (!sessionIds.has(t.s) || !t.path) continue;
    fileDegree.set(t.path, (fileDegree.get(t.path) ?? 0) + 1);
  }
  const keepFile = (path: string): boolean => {
    const d = fileDegree.get(path) ?? 0;
    return d >= minFileDegree && (maxFileDegree === undefined || d <= maxFileDegree);
  };

  const nodes = new Map<string, GraphNode>();
  const links: GraphLink[] = [];
  const sessionDegree = new Map<string, number>();

  for (const s of keep) {
    if (s.project) {
      const pid = `project:${s.project}`;
      if (!nodes.has(pid)) nodes.set(pid, { id: pid, type: "project", label: s.project, project: s.project, val: 4 });
      links.push({ source: `session:${s.id}`, target: pid, kind: "about" });
    }
  }

  for (const t of touched) {
    if (!sessionIds.has(t.s) || !t.path || !keepFile(t.path)) continue;
    const fid = `file:${t.path}`;
    links.push({ source: `session:${t.s}`, target: fid, kind: "touched" });
    sessionDegree.set(t.s, (sessionDegree.get(t.s) ?? 0) + 1);
    if (!nodes.has(fid)) {
      nodes.set(fid, { id: fid, type: "file", label: shortPath(t.path), val: 1 });
    }
  }

  for (const s of keep) {
    const deg = sessionDegree.get(s.id) ?? 0;
    nodes.set(`session:${s.id}`, {
      id: `session:${s.id}`,
      type: "session",
      label: s.title ?? s.id,
      project: s.project,
      ts: s.started_at,
      status: s.status,
      val: 3 + Math.min(deg, 12),
    });
  }
  for (const [path, deg] of fileDegree) {
    if (!keepFile(path)) continue;
    const n = nodes.get(`file:${path}`);
    if (n) n.val = 1 + Math.min(deg, 10);
  }

  return { nodes: [...nodes.values()], links };
}

export interface TimelineData {
  sessions: Array<{ id: string; title: string; project: string; started_at?: string; status?: string; files: number }>;
  projects: string[];
}

export async function timelineData(store: Store): Promise<TimelineData> {
  const [sessions, touched] = await Promise.all([fetchSessions(store), fetchTouched(store)]);
  const deg = new Map<string, number>();
  for (const t of touched) deg.set(t.s, (deg.get(t.s) ?? 0) + 1);
  const projects = [...new Set(sessions.map((s) => s.project ?? "(unscoped)"))].sort();
  return {
    sessions: sessions.map((s) => ({
      id: s.id,
      title: s.title ?? s.id,
      project: s.project ?? "(unscoped)",
      started_at: s.started_at,
      status: s.status,
      files: deg.get(s.id) ?? 0,
    })),
    projects,
  };
}

export interface StatsData {
  counts: { session: number; prompt: number; file: number; document: number; decision: number; commit: number };
  byProject: Array<{ project: string; n: number }>;
  byDay: Array<{ day: string; n: number }>;
  topFiles: Array<{ path: string; label: string; n: number }>;
}

export async function statsData(store: Store): Promise<StatsData> {
  const [sessions, touched] = await Promise.all([fetchSessions(store), fetchTouched(store)]);
  const counts = { session: 0, prompt: 0, file: 0, document: 0, decision: 0, commit: 0 };
  Object.assign(counts, await store.views.counts(Object.keys(counts)));

  const byProjectMap = new Map<string, number>();
  const byDayMap = new Map<string, number>();
  for (const s of sessions) {
    const p = s.project ?? "(unscoped)";
    byProjectMap.set(p, (byProjectMap.get(p) ?? 0) + 1);
    const day = toDay(s.started_at);
    if (day) byDayMap.set(day, (byDayMap.get(day) ?? 0) + 1);
  }
  const fileDeg = new Map<string, number>();
  for (const t of touched) if (t.path) fileDeg.set(t.path, (fileDeg.get(t.path) ?? 0) + 1);

  return {
    counts,
    byProject: [...byProjectMap.entries()].map(([project, n]) => ({ project, n })).sort((a, b) => b.n - a.n),
    byDay: [...byDayMap.entries()].map(([day, n]) => ({ day, n })).sort((a, b) => a.day.localeCompare(b.day)),
    topFiles: [...fileDeg.entries()]
      .map(([path, n]) => ({ path, label: shortPath(path), n }))
      .sort((a, b) => b.n - a.n)
      .slice(0, 15),
  };
}

export interface SessionDetail {
  id: string;
  title?: string;
  summary?: string;
  project?: string;
  started_at?: string;
  status?: string;
  files: string[];
  prompts: Array<{ role: string; text: string }>;
  decisions: Array<{ text: string; kind?: string; confidence?: number }>;
}

export async function sessionDetail(store: Store, id: string): Promise<SessionDetail | null> {
  const s = await store.views.sessionDetail(id);
  if (!s) return null;
  return {
    ...s,
    files: s.files.filter(Boolean),
    prompts: s.prompts.filter((p) => p && p.text).slice(0, 300),
    decisions: s.decisions.filter((d) => d && d.text),
  };
}

export interface ToolCallItem {
  id: string;
  seq: number;
  ts?: string;
  tool: string;
  name: string;
  args: string;
  excerpt: string;
  resultBytes: number;
  isError: boolean;
  /** The stored result was cut; the full one is at /api/tool-call/<id>/result. */
  truncated: boolean;
}

const ELIDED = /\n… \[\d+ characters elided\] …\n/;
const EXCERPT = 600;

/** A page of a session's tool calls, in order, with short excerpts. */
export async function toolCallsData(store: Store, session: string, offset = 0, limit = 100): Promise<{ total: number; calls: ToolCallItem[] }> {
  const [total, rows] = await Promise.all([store.toolCalls.count(session), store.toolCalls.list(session, { offset, limit })]);
  return {
    total,
    calls: rows.map((c) => ({
      id: c.id,
      seq: c.seq,
      ...(c.ts ? { ts: c.ts } : {}),
      tool: c.tool,
      name: c.name,
      args: c.argsText,
      excerpt: c.result.length > EXCERPT ? `${c.result.slice(0, EXCERPT)}…` : c.result,
      resultBytes: c.resultBytes,
      isError: c.isError,
      truncated: ELIDED.test(c.result),
    })),
  };
}

export interface DecisionItem {
  text: string;
  kind: string;
  confidence?: number;
  session: string; // meta id
  title?: string;
  project?: string;
  started_at?: string;
}

/** All extracted decisions/gotchas/TODOs with their originating session, newest first. */
export async function decisionsData(
  store: Store,
  opts: { project?: string; kind?: string } = {},
): Promise<DecisionItem[]> {
  let items = (await store.views.decisions()).filter((d) => d.text);
  if (opts.project) items = items.filter((d) => d.project === opts.project);
  if (opts.kind) items = items.filter((d) => d.kind === opts.kind);
  return items;
}

export interface RelatedData {
  files: Array<{ path: string; label: string }>;
  sessions: Array<{ id: string; title?: string; project?: string; shared: number }>;
  documents: Array<{ id: string; title?: string; project?: string }>;
  commits: Array<{ id: string; message: string; committed_at?: string; shared: number }>;
}

/**
 * Cross-entity "related" for a session, computed at query time (always fresh):
 *  - files it touched,
 *  - other sessions that touched any of the same files (ranked by overlap),
 *  - notes/documents in the same project.
 */
export async function relatedData(store: Store, metaId: string): Promise<RelatedData> {
  const empty: RelatedData = { files: [], sessions: [], documents: [], commits: [] };
  const self = await store.views.sessionFiles(metaId);
  if (!self) return empty;
  const paths = self.files.filter(Boolean);

  // Sessions sharing any of those files (aggregate overlap in JS).
  const shared = new Map<string, number>();
  if (paths.length > 0) {
    for (const r of await store.views.touchedByPaths(paths)) {
      if (r.s === metaId) continue;
      shared.set(r.s, (shared.get(r.s) ?? 0) + 1);
    }
  }
  const topIds = [...shared.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id]) => id);
  let sessions: RelatedData["sessions"] = [];
  if (topIds.length > 0) {
    const meta = await store.views.sessionsByKeys(topIds);
    const byId = new Map(meta.map((m) => [m.id, m]));
    sessions = topIds.map((id) => ({ ...(byId.get(id) ?? { id }), shared: shared.get(id) ?? 0 }));
  }

  let documents: RelatedData["documents"] = [];
  if (self.project) {
    documents = await store.documents.byProject(self.project, 8);
  }

  // Commits that changed any of the same files (overlap-ranked).
  let commits: RelatedData["commits"] = [];
  if (paths.length > 0) {
    const agg = new Map<string, { id: string; message: string; committed_at?: string; shared: number }>();
    for (const r of await store.views.changedByPaths(paths)) {
      const cur = agg.get(r.id);
      if (cur) cur.shared++;
      else agg.set(r.id, { id: r.id, message: r.message, committed_at: r.committed_at, shared: 1 });
    }
    commits = [...agg.values()].sort((a, b) => b.shared - a.shared).slice(0, 8);
  }

  return {
    files: paths.map((path) => ({ path, label: shortPath(path) })),
    sessions,
    documents,
    commits,
  };
}

export interface ProfileData {
  generated?: string;
  patterns: PatternHit[];
  scopedNote?: string;
}

/** Inferred ways-of-working patterns (Layer 2), highest confidence first. */
export async function profileData(
  store: Store,
  opts: { project?: string; includeMuted?: boolean } = {},
): Promise<ProfileData> {
  const patterns = await topPatterns(store, {
    limit: 100,
    project: opts.project,
    includeMuted: opts.includeMuted,
    fillGlobal: Boolean(opts.project),
  });
  const roll = (await getProfile(store)) as { generated?: string } | null;
  let scopedNote: string | undefined;
  if (!opts.project) {
    const n = await store.patterns.countScoped();
    if (n > 0) scopedNote = `${n} more patterns scoped to projects — pick a project`;
  }
  return { generated: roll?.generated, patterns, scopedNote };
}

export { patternEvidence };

export async function searchData(store: Store, q: string, project?: string, embed?: Embedder): Promise<SearchHit[]> {
  if (!q.trim()) return [];
  return hybridSearch(store, q, { project, limit: 30 }, embed);
}

export type DocCorpus = "note" | "file";

export interface DocumentListItem {
  path: string;
  title: string;
  project?: string;
  ext?: string;
  bytes?: number;
  mtime?: string;
  corpus: DocCorpus;
  tags?: string[];
  excerpt?: string;
  pinned?: boolean;
}

export type DocSort = "mtime" | "name";

export interface DocumentFolder {
  name: string;
  path: string;
  n: number;
}

export interface DocumentList {
  corpus: DocCorpus;
  prefix: string;
  total: number;
  offset: number;
  limit: number;
  sort: DocSort;
  ext?: string;
  folders: DocumentFolder[];
  exts: Array<{ ext: string; n: number }>;
  items: DocumentListItem[];
}

export interface DocumentDetail {
  path: string;
  title: string;
  content: string;
  project?: string;
  ext?: string;
  bytes?: number;
  mtime?: string;
  corpus: DocCorpus;
  tags?: string[];
  headings?: string[];
}

function asIso(v: unknown): string | undefined {
  if (!v) return undefined;
  if (typeof v === "string") return v;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function trimSlash(p: string): string {
  return p.replace(/\/+$/, "");
}

function parentDir(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "" : p.slice(0, i);
}

function baseName(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] || p;
}

function underPrefix(path: string, prefix: string): boolean {
  if (!prefix) return true;
  return path === prefix || path.startsWith(`${prefix}/`);
}

function nextFolderName(path: string, prefix: string): string | undefined {
  if (!prefix) return undefined;
  if (!path.startsWith(`${prefix}/`)) return undefined;
  const rel = path.slice(prefix.length + 1);
  const slash = rel.indexOf("/");
  return slash === -1 ? undefined : rel.slice(0, slash);
}

function toListItem(r: {
  path: string;
  title?: string;
  project?: string;
  ext?: string;
  bytes?: number;
  source_mtime?: unknown;
  corpus?: string;
  tags?: string[];
  pinned?: boolean;
}): DocumentListItem {
  return {
    path: r.path,
    title: r.title || baseName(r.path),
    project: r.project,
    ext: r.ext,
    bytes: r.bytes,
    mtime: asIso(r.source_mtime),
    corpus: r.corpus === "note" ? "note" : "file",
    tags: r.tags,
    pinned: r.pinned === true,
  };
}

function sortDocs(items: DocumentListItem[], sort: DocSort): DocumentListItem[] {
  const copy = [...items];
  copy.sort((a, b) => {
    const pin = Number(b.pinned) - Number(a.pinned);
    if (pin) return pin;
    if (sort === "name") return baseName(a.path).localeCompare(baseName(b.path));
    return (b.mtime ?? "").localeCompare(a.mtime ?? "");
  });
  return copy;
}

function extCounts(items: Array<{ ext?: string }>): Array<{ ext: string; n: number }> {
  const map = new Map<string, number>();
  for (const it of items) {
    const ext = (it.ext ?? "").toLowerCase();
    if (!ext) continue;
    map.set(ext, (map.get(ext) ?? 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([ext, n]) => ({ ext, n }));
}

/** Folder drill-down plus a page of files. `q` is a recursive path/title filter. */
export async function documentsList(
  store: Store,
  opts: {
    corpus: DocCorpus;
    q?: string;
    project?: string;
    prefix?: string;
    ext?: string;
    sort?: DocSort;
    limit?: number;
    offset?: number;
  } = { corpus: "note" },
): Promise<DocumentList> {
  const corpus = opts.corpus === "file" ? "file" : "note";
  const limit = Math.min(200, Math.max(1, opts.limit ?? 60));
  const offset = Math.max(0, opts.offset ?? 0);
  const q = (opts.q ?? "").trim().toLowerCase();
  const project = opts.project || undefined;
  const prefix = trimSlash(opts.prefix ?? "");
  const ext = (opts.ext ?? "").trim().toLowerCase();
  const sort: DocSort = opts.sort === "name" ? "name" : "mtime";
  const cfg = ingestSettings();
  const roots = (corpus === "note" ? cfg.notes.roots : cfg.files.roots).map(trimSlash).filter(Boolean);

  const rows = await store.documents.list({ corpus, project, q, limit: 20000 });

  const inPrefix = rows.filter((r) => r.path).filter((r) => underPrefix(r.path, prefix)).map(toListItem);
  const exts = extCounts(inPrefix);
  const scanned = ext ? inPrefix.filter((d) => (d.ext ?? "").toLowerCase() === ext) : inPrefix;

  if (q) {
    const ordered = sortDocs(scanned, sort);
    return {
      corpus, prefix, sort, ext: ext || undefined,
      total: ordered.length, offset, limit, folders: [], exts,
      items: ordered.slice(offset, offset + limit),
    };
  }

  let folders: DocumentFolder[] = [];
  let here: DocumentListItem[] = [];
  if (!prefix) {
    folders = roots.map((root) => ({
      name: baseName(root),
      path: root,
      n: scanned.filter((d) => underPrefix(d.path, root)).length,
    })).filter((f) => f.n > 0);
    here = scanned.filter((d) => roots.includes(parentDir(d.path)));
  } else {
    const map = new Map<string, number>();
    for (const d of scanned) {
      const name = nextFolderName(d.path, prefix);
      if (name) map.set(name, (map.get(name) ?? 0) + 1);
    }
    folders = [...map.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, n]) => ({ name, path: `${prefix}/${name}`, n }));
    here = scanned.filter((d) => parentDir(d.path) === prefix);
  }

  const ordered = sortDocs(here, sort);
  return {
    corpus, prefix, sort, ext: ext || undefined,
    total: ordered.length, offset, limit, folders, exts,
    items: ordered.slice(offset, offset + limit),
  };
}

export async function documentDetail(store: Store, filePath: string): Promise<DocumentDetail | null> {
  if (!filePath) return null;
  const r = await store.documents.get(filePath);
  if (!r?.path) return null;
  const content = String(r.content ?? "");
  return {
    path: r.path,
    title: r.title || r.path.split("/").pop() || r.path,
    content: content.length > 200_000 ? content.slice(0, 200_000) + "\n\n… truncated" : content,
    project: r.project,
    ext: r.ext,
    bytes: r.bytes,
    mtime: asIso(r.source_mtime),
    corpus: r.corpus === "note" ? "note" : "file",
    tags: r.tags,
    headings: r.headings,
  };
}

export interface BacklogActivity {
  at: string;
  sessions: number;
  session: string;
}

export type BacklogRow = BacklogItem & {
  active?: BacklogActivity;
  suggested?: BacklogStatus;
};

export interface BacklogTopic {
  topic: string;
  counts: Partial<Record<BacklogKind, number>>;
  statusCounts: Partial<Record<BacklogStatus, number>>;
  activeCount: number;
  openTasks: number;
  sections: Array<{ kind: BacklogKind; items: BacklogRow[] }>;
}

export interface BacklogTree {
  topics: BacklogTopic[];
  activeDays: number;
}

/**
 * Sessions in the last `days` that touched a backlog file, keyed by topic and
 * in-repo path. Cursor records both `PLAN.md` (relative to the workspace) and
 * absolute paths, so both forms are indexed.
 */
async function recentTouches(store: Store, days: number): Promise<Map<string, BacklogActivity>> {
  const out = new Map<string, BacklogActivity>();
  if (!(days > 0)) return out;
  const counted = new Set<string>();
  for (const s of await store.views.recentTouches(days)) {
    const at = s.at instanceof Date ? s.at.toISOString() : String(s.at ?? "");
    for (const p of s.paths) {
      const key = path.isAbsolute(p)
        ? docIdentity(p).fingerprint
        : `doc:${canonicalRepo(s.project)}:${p.replace(/^\.\//, "")}`;
      const seenKey = `${key}\0${s.key}`;
      const fresh = !counted.has(seenKey);
      counted.add(seenKey);
      const prev = out.get(key);
      if (!prev) {
        out.set(key, { at, sessions: 1, session: s.key });
        continue;
      }
      if (fresh) prev.sessions++;
      if (at > prev.at) {
        prev.at = at;
        prev.session = s.key;
      }
    }
  }
  return out;
}

/** Topics, then kind sections. The header project filter is translated before the compare. */
export async function backlogData(
  store: Store,
  opts: { project?: string; statuses?: BacklogStatus[]; missing?: boolean; active?: boolean; activeDays?: number },
): Promise<BacklogTree> {
  const activeDays = opts.activeDays ?? 7;
  const statuses = opts.statuses?.length ? opts.statuses : ["open", "in_progress"];
  const rows = await store.backlog.byStatus(statuses);
  const touches = await recentTouches(store, activeDays);
  const topicFilter = opts.project ? canonicalRepo(opts.project) : undefined;
  const byTopic = new Map<string, BacklogRow[]>();
  for (const row of rows) {
    const topic = String(row.topic ?? "unscoped");
    if (topicFilter && topic !== topicFilter) continue;
    if (!opts.missing && row.source_present === false) continue;
    const status = row.status as BacklogStatus;
    const docStatus = typeof row.doc_status === "string" ? row.doc_status : undefined;
    const active = touches.get(String(row.fingerprint ?? ""));
    const fromDoc = statusFromDoc(docStatus);
    let suggested: BacklogStatus | undefined;
    if (fromDoc && fromDoc !== status && (status === "open" || (status === "in_progress" && fromDoc !== "open"))) suggested = fromDoc;
    else if (!fromDoc && active && status === "open") suggested = "in_progress";
    if (opts.active && !active && status !== "in_progress" && suggested !== "in_progress") continue;
    const item: BacklogRow = {
      id: String(row.fingerprint ?? ""),
      text: String(row.text ?? ""),
      kind: row.kind as BacklogKind,
      status,
      project: typeof row.project === "string" ? row.project : undefined,
      topic,
      source_table: String(row.source_table ?? ""),
      source_id: String(row.source_id ?? ""),
      source_present: row.source_present !== false,
      claimed_by: typeof row.claimed_by === "string" ? row.claimed_by : undefined,
      updated_at: row.updated_at ? String(row.updated_at) : undefined,
      doc_status: docStatus,
      active,
      suggested,
    };
    const list = byTopic.get(topic) ?? [];
    list.push(item);
    byTopic.set(topic, list);
  }
  const rank = (item: BacklogRow) => (item.status === "in_progress" ? 0 : item.active ? 1 : 2);
  const topics: BacklogTopic[] = [...byTopic.entries()].map(([topic, items]) => {
    const counts: Partial<Record<BacklogKind, number>> = {};
    const statusCounts: Partial<Record<BacklogStatus, number>> = {};
    for (const item of items) {
      counts[item.kind] = (counts[item.kind] ?? 0) + 1;
      statusCounts[item.status] = (statusCounts[item.status] ?? 0) + 1;
    }
    const sectionOrder: BacklogKind[] = ["plan", "rfc", "proposal", "spec", "idea", "activity", "task"];
    const sections = sectionOrder.flatMap((kind) => {
      const sectionItems = items.filter((item) => item.kind === kind);
      if (sectionItems.length === 0) return [];
      sectionItems.sort((a, b) => rank(a) - rank(b) || a.text.localeCompare(b.text));
      return [{ kind, items: sectionItems }];
    });
    return {
      topic,
      counts,
      statusCounts,
      activeCount: items.filter((item) => item.active || item.status === "in_progress").length,
      openTasks: items.filter((item) => item.kind !== "task" && item.status === "open").length,
      sections,
    };
  });
  topics.sort((a, b) => {
    if (a.topic === "unscoped") return 1;
    if (b.topic === "unscoped") return -1;
    return b.activeCount - a.activeCount || b.openTasks - a.openTasks || a.topic.localeCompare(b.topic);
  });
  return { topics, activeDays };
}

function shortPath(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length <= 2 ? p : `…/${parts.slice(-2).join("/")}`;
}

function toDay(value: unknown): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}
