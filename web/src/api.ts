// Typed client for the local memorcy API (src/serve/server.ts).

export interface GraphNode {
  id: string;
  type: "session" | "file" | "project";
  label: string;
  project?: string;
  ts?: string;
  status?: string;
  val: number;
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

export interface Stats {
  counts: { session: number; prompt: number; file: number; document: number; decision: number; commit: number };
  byProject: Array<{ project: string; n: number }>;
  byDay: Array<{ day: string; n: number }>;
  topFiles: Array<{ path: string; label: string; n: number }>;
}

export interface TimelineSession {
  id: string;
  title: string;
  project: string;
  started_at?: string;
  status?: string;
  files: number;
}
export interface Timeline {
  sessions: TimelineSession[];
  projects: string[];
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
  truncated: boolean;
}

export interface DecisionItem {
  text: string;
  kind: string;
  confidence?: number;
  session: string;
  title?: string;
  project?: string;
  started_at?: string;
}

export interface RelatedData {
  files: Array<{ path: string; label: string }>;
  sessions: Array<{ id: string; title?: string; project?: string; shared: number }>;
  documents: Array<{ id: string; title?: string; project?: string }>;
  commits: Array<{ id: string; message: string; committed_at?: string; shared: number }>;
}

export interface SearchHit {
  id: string;
  type: string;
  title: string;
  ts?: string;
  project?: string;
  score: number;
  snippet?: string;
  /** Which search found the hit: keywords, meaning, or both. Absent when embeddings are off. */
  via?: "bm25" | "vector" | "both";
}

export interface EmbeddingStatus {
  mode: string;
  model?: string;
  dim?: number;
  coverage: Array<{ table: string; rows: number; embedded: number }>;
}

export type DocCorpus = "note" | "file";

export type DocSort = "mtime" | "name";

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

export interface IngestSettings {
  notes: {
    enabled: boolean;
    roots: string[];
    exts: string[];
    maxBytes: number;
    infer: boolean;
    wikilinks: boolean;
    mentions: boolean;
  };
  files: {
    enabled: boolean;
    roots: string[];
    exts: string[];
    maxBytes: number;
    intervalMs: number;
  };
  cursor: {
    skipPrefixes: string[];
  };
  backlog: {
    skip: string[];
  };
  sessions?: {
    sources: string[];
    intervalMs: number;
  };
  digest?: {
    intervalMs: number;
  };
}

export interface PruneSessionsResult {
  prefixes: string[];
  sessions: number;
  projects: number;
  files: number;
  settings: IngestSettings;
}

export interface Pattern {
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
  bind?: "hint" | "default" | "strong";
}
export interface Profile {
  generated?: string;
  patterns: Pattern[];
  scopedNote?: string;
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

export interface BacklogItem {
  id: string;
  text: string;
  kind: string;
  status: string;
  project?: string;
  topic: string;
  source_table: string;
  source_id: string;
  source_present: boolean;
  claimed_by?: string;
  updated_at?: string;
  doc_status?: string;
  active?: { at: string; sessions: number; session: string };
  suggested?: string;
}
export interface BacklogTree {
  topics: Array<{
    topic: string;
    counts: Record<string, number>;
    statusCounts: Record<string, number>;
    activeCount: number;
    openTasks: number;
    sections: Array<{ kind: string; items: BacklogItem[] }>;
  }>;
  activeDays: number;
}

export interface ArchivedFile {
  source: string;
  path: string;
  size: number;
  mtime: string;
  hash: string;
  sessionKey: string | null;
  firstSeen: string;
  lastSeen: string;
  lastSnapshot: string;
  deletedAt?: string;
  versions: number;
}

export interface ArchiveSnapshot {
  id: string;
  takenAt: string;
  files: number;
  bytesRaw: number;
  bytesNew: number;
  newChunks: number;
  seconds: number;
  errors: number;
}

export interface ArchiveStatus {
  enabled: boolean;
  dir: string;
  intervalMs: number;
  summary: { snapshots: number; last?: ArchiveSnapshot; files: number; deleted: number; sessions: number; deletedSessions: number };
  snapshots: ArchiveSnapshot[];
}

export const archiveFileUrl = (f: { source: string; path: string }) =>
  `/api/archive/file?${new URLSearchParams({ source: f.source, path: f.path })}`;

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json() as Promise<T>;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `${url} -> ${res.status}`;
    try {
      const err = (await res.json()) as { error?: string };
      if (err.error) msg = err.error;
    } catch { /* ignore */ }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export const api = {
  stats: () => get<Stats>("/api/stats"),
  graph: (project?: string) => get<GraphData>(`/api/graph${project ? `?project=${encodeURIComponent(project)}` : ""}`),
  timeline: () => get<Timeline>("/api/timeline"),
  profile: (project?: string, all?: boolean) => {
    const q = new URLSearchParams();
    if (project) q.set("project", project);
    if (all) q.set("all", "1");
    const qs = q.toString();
    return get<Profile>(`/api/profile${qs ? `?${qs}` : ""}`);
  },
  profileEvidence: (key: string) =>
    get<PatternEvidence>(`/api/profile/evidence?key=${encodeURIComponent(key)}`),
  profilePref: async (key: string, state: "pin" | "mute" | "default") => {
    const res = await fetch("/api/profile/pref", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, state }),
    });
    if (!res.ok) throw new Error(`/api/profile/pref -> ${res.status}`);
    return res.json() as Promise<{ ok: boolean }>;
  },
  decisions: (project?: string, kind?: string) =>
    get<DecisionItem[]>(
      `/api/decisions?${new URLSearchParams({ ...(project ? { project } : {}), ...(kind ? { kind } : {}) }).toString()}`,
    ),
  search: (q: string, project?: string) =>
    get<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}${project ? `&project=${encodeURIComponent(project)}` : ""}`),
  session: (id: string) => get<SessionDetail>(`/api/session/${encodeURIComponent(id)}`),
  related: (id: string) => get<RelatedData>(`/api/related/${encodeURIComponent(id)}`),
  toolCalls: (session: string, offset = 0) =>
    get<{ total: number; calls: ToolCallItem[] }>(`/api/tool-calls?session=${encodeURIComponent(session)}&offset=${offset}`),
  toolCallResult: (id: string) =>
    get<{ result: string; isError: boolean; from: "live" | "archive" }>(`/api/tool-call/${encodeURIComponent(id)}/result`),
  documents: (opts: {
    corpus: DocCorpus;
    q?: string;
    project?: string;
    prefix?: string;
    ext?: string;
    sort?: DocSort;
    limit?: number;
    offset?: number;
  }) => {
    const q = new URLSearchParams({ corpus: opts.corpus });
    if (opts.q) q.set("q", opts.q);
    if (opts.project) q.set("project", opts.project);
    if (opts.prefix) q.set("prefix", opts.prefix);
    if (opts.ext) q.set("ext", opts.ext);
    if (opts.sort) q.set("sort", opts.sort);
    if (opts.limit != null) q.set("limit", String(opts.limit));
    if (opts.offset != null) q.set("offset", String(opts.offset));
    return get<DocumentList>(`/api/documents?${q}`);
  },
  document: (path: string) => get<DocumentDetail>(`/api/document?path=${encodeURIComponent(path)}`),
  config: () => get<IngestSettings>("/api/config"),
  saveConfig: async (body: Partial<IngestSettings>) => {
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      let msg = `/api/config -> ${res.status}`;
      try {
        const err = (await res.json()) as { error?: string };
        if (err.error) msg = err.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.json() as Promise<IngestSettings>;
  },
  backlog: (project?: string, status?: string, opts: { active?: boolean; missing?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (project) q.set("project", project);
    if (status) q.set("status", status);
    if (opts.active) q.set("active", "1");
    if (opts.missing) q.set("missing", "1");
    const qs = q.toString();
    return get<BacklogTree>(`/api/backlog${qs ? `?${qs}` : ""}`);
  },
  backlogAdd: (body: { text: string; kind: string; project?: string; agent: string }) =>
    postJson<{ item: BacklogItem }>("/api/backlog", body),
  backlogClaim: (body: { agent: string; project?: string; kind?: string; id?: string }) =>
    postJson<{ item: BacklogItem | null }>("/api/backlog/claim", body),
  backlogStatus: (body: { id: string; status: string; agent: string }) =>
    postJson<{ item: BacklogItem }>("/api/backlog/status", body),
  archive: () => get<ArchiveStatus>("/api/archive"),
  embeddings: () => get<EmbeddingStatus>("/api/embeddings"),
  archiveSession: (id: string) => get<ArchivedFile[]>(`/api/archive/session?id=${encodeURIComponent(id)}`),
  archiveRestore: (session: string) =>
    postJson<{ dest: string; files: Array<{ source: string; path: string; snapshot: string }> }>("/api/archive/restore", { session }),
  pruneSessions: async (skipPrefixes: string[]) => {
    const res = await fetch("/api/prune-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ skipPrefixes }),
    });
    if (!res.ok) {
      let msg = `/api/prune-sessions -> ${res.status}`;
      try {
        const err = (await res.json()) as { error?: string };
        if (err.error) msg = err.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.json() as Promise<PruneSessionsResult>;
  },
};
