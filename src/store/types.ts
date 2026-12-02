/**
 * The storage boundary. Every query lives behind this interface; nothing outside
 * `src/store/` talks to a database. Identifiers are plain values: sessions by
 * `<tool>::<sessionId>`, documents by path, anything else by {@link NodeRef}.
 * Datetimes come back as node-postgres returns them (a `Date`), so callers
 * normalize with their own helpers.
 */
import type { SessionStatus } from "../core/types.ts";

/** `<tool>::<sessionId>`, the session's stable id. */
export type SessionKey = string;

export type Instant = string | Date;

export interface NodeRef {
  table: string;
  id: string;
}

export const SEARCH_TABLES = ["session", "prompt", "document", "decision", "commit", "tool_call"] as const;
export type SearchTable = (typeof SEARCH_TABLES)[number];

/** One full-text or vector hit, best first within its table. */
export interface RankedRow {
  id: string;
  type: string;
  title: string;
  ts?: string;
  project?: string;
  pinned?: boolean;
  /** The matching part of a long row, such as the best note chunk of a document. */
  snippet?: string;
  /** Engine-specific relevance. Only comparable within one table and one engine. */
  score: number;
}

export interface TextSearchOpts {
  project?: string;
  tag?: string;
  /** Tool calls only: normalized tool kind, e.g. `shell`. */
  tool?: string;
  limit: number;
}

// ---------- sessions, projects, files ----------

export interface SessionUpsert {
  tool: string;
  sessionId: string;
  project: string;
  title?: string;
  startedAt?: string;
  mtime?: string;
}

export interface SessionContent {
  externalId?: string;
  title?: string;
  project?: string;
  prompts: Array<{ role: string; text: string }>;
  files: string[];
  commands: string[];
}

export interface SessionRow {
  tool: string;
  externalId: string;
  project?: string;
}

export interface DecisionInput {
  text: string;
  kind?: string;
  confidence?: number;
}

export interface SessionStore {
  upsertProject(name: string): Promise<void>;
  /** Slugs from `candidates` that exist as projects. */
  knownProjects(candidates: string[]): Promise<string[]>;
  projectSlugs(): Promise<string[]>;
  /** Delete projects and their `about` edges. */
  deleteProjects(slugs: string[]): Promise<void>;

  /**
   * Marks the session 'ingesting' so nothing enriches it mid-write. The writer
   * finishes with setStatus('raw') or setSummary.
   */
  upsert(s: SessionUpsert): Promise<SessionKey>;
  exists(key: SessionKey): Promise<boolean>;
  /** Stored source mtime (ISO or null) per session key; null while 'ingesting', so an interrupted write is redone. */
  mtimes(): Promise<Map<SessionKey, string | null>>;
  list(): Promise<SessionRow[]>;
  /** Drop prompts, decisions, and touched/ran edges so the transcript can be re-read. Tool calls are diffed by `toolCalls.replace`. */
  clearContent(key: SessionKey): Promise<void>;
  clearCommands(key: SessionKey): Promise<void>;
  /** clearContent plus the session row, its `about` edge, and `evidence` pointing at it. */
  delete(key: SessionKey): Promise<void>;

  addPrompt(key: SessionKey, p: { role: string; text: string; ts?: string }): Promise<void>;
  /** `text` is already scrubbed and trimmed. Command nodes are shared across sessions. */
  addCommand(key: SessionKey, text: string): Promise<void>;
  touchFile(key: SessionKey, path: string, op: string): Promise<void>;
  addDecision(owner: NodeRef, d: DecisionInput): Promise<void>;

  setStatus(key: SessionKey, status: SessionStatus): Promise<void>;
  /** 'raw' → 'enriching' atomically; false if the session was not raw. */
  claimRaw(key: SessionKey): Promise<boolean>;
  /** Sets summary, optional title, and status 'ready'. */
  setSummary(key: SessionKey, s: { summary: string; title?: string }): Promise<void>;
  content(key: SessionKey): Promise<SessionContent | null>;
  /** Sessions waiting for enrichment. */
  rawKeys(): Promise<SessionKey[]>;

  filePaths(): Promise<string[]>;
  /** Paths still pointed at by a touched, changed, or mentions edge. */
  referencedFilePaths(): Promise<string[]>;
  deleteFiles(paths: string[]): Promise<void>;
}

// ---------- documents ----------

export interface DocumentUpsert {
  path: string;
  title?: string;
  content?: string;
  project?: string;
  ext?: string;
  bytes?: number;
  mtime?: string;
  tags?: string[];
  headings?: string[];
  frontmatter?: Record<string, unknown>;
  corpus?: "note" | "file";
}

export interface DocumentChunk {
  /** Heading path above the chunk, e.g. `Setup > Linux`. */
  heading?: string;
  text: string;
}

export interface DocumentListRow {
  path: string;
  title?: string;
  project?: string;
  ext?: string;
  bytes?: number;
  source_mtime?: Instant;
  corpus?: string;
  tags?: string[];
  pinned?: boolean;
}

export interface DocumentRow extends DocumentListRow {
  content?: string;
  headings?: string[];
}

export interface DocumentStore {
  upsert(d: DocumentUpsert): Promise<void>;
  /** Replace the document's chunks; chunk ids are `<path>#<ordinal>`, from 1. */
  setChunks(path: string, chunks: DocumentChunk[]): Promise<void>;
  /** Drop extracted decisions and the decided/mentions/links/about edges the document owns. */
  clearDerived(path: string): Promise<void>;
  /** Link to existing file nodes by exact path or `/`-suffix. Candidates without a `/` are ignored by callers. */
  relateMentions(path: string, candidates: string[]): Promise<void>;
  /** Link to other documents by title or file name, same project when given. */
  relateLinks(path: string, targets: string[], project?: string): Promise<void>;
  mtimes(): Promise<Map<string, string | null>>;
  paths(): Promise<string[]>;
  /** Delete documents and their `about` edges. */
  deleteByPaths(paths: string[]): Promise<void>;
  /** Path, title, and project of every document. */
  heads(): Promise<Array<{ path?: string; title?: string; project?: string }>>;
  /** First `chars` characters of the content. */
  contentHead(path: string, chars: number): Promise<string>;
  list(opts: { corpus: "note" | "file"; project?: string; q: string; limit: number }): Promise<DocumentListRow[]>;
  /** By path, or by record key for links from search results. */
  get(pathOrKey: string): Promise<DocumentRow | null>;
  byProject(project: string, limit: number): Promise<Array<{ id: string; title?: string; project?: string }>>;
}

// ---------- commits ----------

export interface CommitInput {
  hash: string;
  message: string;
  author?: string;
  branch?: string;
  project?: string;
  committedAt?: string;
  files: string[];
}

/** One row per commit hash; every repo it was seen in is kept as a location. */
export interface CommitStore {
  /** Hashes already recorded for this repo location. */
  hashes(repo: string): Promise<Set<string>>;
  add(repo: string, c: CommitInput): Promise<void>;
  /** Point commits whose shown repo is gone at a location among `liveRepos`; returns how many moved. */
  settle(liveRepos: string[]): Promise<number>;
}

// ---------- search ----------

export interface SearchStore {
  /** Best-first full-text hits for one table, for the query as the user typed it. */
  text(table: SearchTable, query: string, opts: TextSearchOpts): Promise<RankedRow[]>;
  /**
   * Best-first nearest neighbours, scored by cosine similarity, so scores compare
   * across tables. Documents match on their own vector or their best chunk.
   * Throws when vectors are not indexed.
   */
  vector(table: VectorTable, vec: number[], opts: { limit: number; project?: string }): Promise<RankedRow[]>;
}

// ---------- read views ----------

export interface DigestSession {
  project?: string;
  title?: string;
  summary?: string;
  started_at?: string;
  files?: string[];
  pinned?: boolean;
  decisions?: Array<{ text: string; kind?: string }>;
}

export interface SessionLiteRow {
  id: string;
  title?: string;
  project?: string;
  started_at?: string;
  status?: string;
}

export interface SessionDetailRow {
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

export interface DecisionRow {
  text: string;
  kind: string;
  confidence?: number;
  session: string;
  title?: string;
  project?: string;
  started_at?: string;
}

export interface ViewStore {
  /** Ready sessions, pinned first then newest. */
  recentSessions(limit: number): Promise<DigestSession[]>;
  /** Ready sessions of one project, newest first, with recent prompts. */
  resumeSessions(project: string, limit: number): Promise<unknown[]>;
  sessions(): Promise<SessionLiteRow[]>;
  /** Every session → file `touched` pair. */
  touched(): Promise<Array<{ s: string; path: string | null }>>;
  touchedByPaths(paths: string[]): Promise<Array<{ s: string; path: string }>>;
  changedByPaths(paths: string[]): Promise<Array<{ id: string; message: string; committed_at?: string; path: string }>>;
  sessionsByKeys(keys: SessionKey[]): Promise<Array<{ id: string; title?: string; project?: string }>>;
  sessionDetail(key: SessionKey): Promise<SessionDetailRow | null>;
  sessionFiles(key: SessionKey): Promise<{ project?: string; files: string[] } | null>;
  /** Sessions active in the last `days`, with the file paths they touched. */
  recentTouches(days: number): Promise<Array<{ key: string; project?: string; at?: Instant; paths: string[] }>>;
  decisions(): Promise<DecisionRow[]>;
  counts(tables: string[]): Promise<Record<string, number>>;
  /** One record as stored, or null. */
  node(ref: NodeRef): Promise<Record<string, unknown> | null>;
}

// ---------- patterns ----------

export interface PatternRecord {
  kind: string;
  key: string;
  label: string;
  action?: string;
  symbol?: string;
  score: number;
  support: number;
  scope?: string;
  muted?: boolean;
  pinned?: boolean;
  firstSeen?: string;
  lastSeen?: string;
}

export interface PatternRow {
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
}

export interface PatternFilter {
  kind?: string;
  includeMuted: boolean;
  /** A project slug, or '*' for global rows (scope '*' or unset). */
  scope: string;
}

export interface EvidenceRecord {
  type: string;
  id: string;
  title: string;
  ts?: Instant;
  project?: string;
}

/** Inputs to pattern inference. Ids are {@link NodeRef}s, carried back into {@link PatternStore.upsert}. */
export interface ToolOutcome {
  session: string;
  project?: string;
  ts?: Instant;
  tool: string;
  args: string;
  /** A tool error, or a non-zero exit code in a shell result. */
  failed: boolean;
  result?: string;
}

export interface PatternEvidenceInput {
  sessions: Array<{
    id: NodeRef;
    ts?: Instant;
    project?: string;
    files?: string[];
    commands?: Array<{ id?: NodeRef; text?: string }>;
    decisions?: Array<{ id?: NodeRef; text?: string; kind?: string }>;
    prompts?: string[];
  }>;
  commits: Array<{ id: NodeRef; ts?: Instant; project?: string; message?: string; files?: string[] }>;
  documents: Array<{ project?: string; decisions?: Array<{ id?: NodeRef; text?: string; kind?: string }> }>;
}

export interface PatternStore {
  /** Delete every pattern and evidence edge. Never touches prefs. */
  clear(): Promise<void>;
  upsert(p: PatternRecord, evidence: NodeRef[]): Promise<void>;
  list(filter: PatternFilter): Promise<PatternRow[]>;
  /** Unmuted patterns scoped to a project. */
  countScoped(): Promise<number>;
  support(key: string): Promise<number>;
  evidence(key: string): Promise<EvidenceRecord[]>;
  /** Session that produced each decision, keyed by decision id. */
  decisionSessions(decisionIds: string[]): Promise<Array<{ did: string; session: string; project?: string }>>;
  setProfile(data: unknown, scope?: string): Promise<void>;
  profile(): Promise<unknown>;
  loadEvidence(withPrompts: boolean): Promise<PatternEvidenceInput>;
  /** Every tool call's outcome; `result` only for failed ones. */
  toolOutcomes(): Promise<ToolOutcome[]>;

  prefs(): Promise<Array<{ key: string; state?: string; action?: string }>>;
  deletePref(key: string): Promise<void>;
  upsertPref(key: string, state: string, action?: string | null): Promise<void>;
  /** Copy pin/mute onto live rows; with `withScopes`, also every `key@scope` variant. */
  applyPref(key: string, flags: { muted: boolean; pinned: boolean }, withScopes: boolean): Promise<void>;
}

// ---------- backlog ----------

export interface BacklogWrite {
  fingerprint: string;
  text: string;
  kind: string;
  topic: string;
  project?: string;
  source_table: string;
  source_id: string;
  /** Present for document rows; null clears. */
  rel_path?: string | null;
  doc_status?: string | null;
  isDocument: boolean;
}

export interface BacklogStaleRow {
  fingerprint: string;
  status: string;
  claimed_by?: string;
  claimed_at?: unknown;
  updated_by?: string;
  source_id: string;
  rel_path?: string;
}

export interface BacklogStore {
  /** Insert or refresh. Keeps status, claim, and created_at of an existing row. */
  upsert(row: BacklogWrite): Promise<void>;
  markSourceMissing(sourceTable: string, sourceId: string, keepFingerprints: string[]): Promise<void>;
  markMissingBySource(sourceTable: string, sourceIds: string[]): Promise<void>;
  markMissing(fingerprints: string[]): Promise<void>;
  /** Oldest open rows matching the filter. */
  openCandidates(filter: { fingerprint?: string; topic?: string; kind?: string }, limit: number): Promise<string[]>;
  /** Open → in_progress for `agent`; null if someone else got there first. */
  claim(fingerprint: string, agent: string): Promise<Record<string, unknown> | null>;
  status(fingerprint: string): Promise<string | undefined>;
  /** Compare-and-set on status; moving to open clears the claim. Null if status changed underneath. */
  setStatus(fingerprint: string, from: string, to: string, agent: string): Promise<Record<string, unknown> | null>;
  get(fingerprint: string): Promise<Record<string, unknown> | null>;
  /** Delete scraped task rows sourced from sessions or documents; returns how many. */
  deleteScrapedTasks(): Promise<number>;
  documentRows(): Promise<BacklogStaleRow[]>;
  /** Move status and claim from an old row onto an open target row. */
  transfer(targetFingerprint: string, from: BacklogStaleRow): Promise<void>;
  delete(fingerprints: string[]): Promise<void>;
  byStatus(statuses: string[]): Promise<Array<Record<string, unknown>>>;
  countByStatus(): Promise<Record<string, number>>;
}

// ---------- maintenance and graph ----------

export interface CuratedCounts {
  pinned_sessions: number;
  pinned_documents: number;
  tagged_sessions: number;
  tagged_documents: number;
  backlog_claimed: number;
}

export interface MaintenanceStore {
  count(table: string): Promise<number>;
  curated(): Promise<CuratedCounts>;
  /** Pins and tags exist only on sessions and documents. */
  setPinned(ref: NodeRef, pinned: boolean): Promise<void>;
  addTags(ref: NodeRef, tags: string[]): Promise<void>;
  pinned(): Promise<Array<{ type: string; title?: string; project?: string; tags?: string[] }>>;
  /** Write a full dump to `file`. */
  backup(file: string): Promise<void>;
  restore(file: string): Promise<void>;
  /** File extension a backup gets by default. */
  readonly backupExt: string;
  /** Rebuild the full-text indexes, which keep deleted rows until rebuilt. Does not block writes. */
  rebuildTextIndexes(): Promise<Array<{ index: string; before: number; after: number; seconds: number }>>;
}

export interface GraphStore {
  /**
   * Records reached from `from` along `path`, e.g. `<-touched<-session`.
   * The path is parsed against known edge and table names; anything else throws.
   */
  traverse(from: NodeRef, path: string): Promise<unknown[]>;
}

// ---------- jobs ----------

export interface JobStore {
  /** Calls `onRaw` whenever a session is written with status 'raw'. Returns an unsubscribe. */
  onRawSession(onRaw: (key: SessionKey) => void): Promise<() => Promise<void>>;
}

// ---------- tool calls ----------

export interface ToolCallInput {
  callId: string;
  seq: number;
  ts?: string;
  /** Normalized kind: shell, read, edit, write, delete, search, web, mcp:<server>/<tool>, … */
  tool: string;
  /** The tool's own name. */
  name: string;
  args?: unknown;
  /** One-line summary of the arguments (command, path, pattern). */
  argsText: string;
  /** Scrubbed and capped. */
  result: string;
  /** Size of the full result before capping. */
  resultBytes: number;
  isError: boolean;
  ref?: Record<string, string | number>;
}

export interface ToolCallRow extends ToolCallInput {
  id: string;
  sessionId: SessionKey;
}

export interface ToolCallStore {
  /** Replace a session's tool calls. */
  replace(key: SessionKey, calls: ToolCallInput[]): Promise<void>;
  list(key: SessionKey, opts?: { limit?: number; offset?: number }): Promise<ToolCallRow[]>;
  get(id: string): Promise<ToolCallRow | null>;
  count(key?: SessionKey): Promise<number>;
}

// ---------- archive catalog ----------

export interface ArchiveSnapshotInfo {
  id: string;
  takenAt: string;
  sources: string[];
  files: number;
  bytesRaw: number;
  bytesNew: number;
  newChunks: number;
  seconds: number;
  errors: number;
}

export interface ArchiveCatalogRow {
  source: string;
  path: string;
  size: number;
  mtime: string;
  hash: string;
  sessionKey: string | null;
}

export interface ArchivedFile extends ArchiveCatalogRow {
  firstSeen: string;
  lastSeen: string;
  lastSnapshot: string;
  /** When the file was first missing from a snapshot of its source. */
  deletedAt?: string;
  versions: number;
}

export interface ArchiveSummary {
  snapshots: number;
  last?: ArchiveSnapshotInfo;
  files: number;
  deleted: number;
  sessions: number;
  deletedSessions: number;
}

/** Index over the archive directory, which stays the source of truth. */
export interface ArchiveStore {
  /** Upsert the snapshot's files; files of its sources not in it are marked deleted. */
  recordSnapshot(info: ArchiveSnapshotInfo, files: ArchiveCatalogRow[]): Promise<{ added: number; changed: number; deleted: number }>;
  forgetSnapshots(ids: string[]): Promise<void>;
  files(filter: { sessionKey?: string; source?: string; deleted?: boolean; limit?: number }): Promise<ArchivedFile[]>;
  snapshots(limit?: number): Promise<ArchiveSnapshotInfo[]>;
  summary(): Promise<ArchiveSummary>;
  /** Session keys whose every archived file is gone at the source. */
  deletedSessions(): Promise<string[]>;
  clear(): Promise<void>;
}

// ---------- embeddings ----------

/** Embedded tables in the order the queue works through them. Commands and tool calls stay full-text only. */
export const EMBED_TABLES = ["session", "decision", "commit", "prompt", "document", "document_chunk"] as const;
export type EmbedTable = (typeof EMBED_TABLES)[number];
/** Tables that come back as vector hits. Chunks surface through their document. */
export const VECTOR_TABLES = ["session", "decision", "commit", "prompt", "document"] as const;
export type VectorTable = (typeof VECTOR_TABLES)[number];

/** A row whose text has no vector for the configured model yet, or whose text changed since. */
export interface EmbedJob {
  id: string;
  text: string;
  hash: string;
}

export interface EmbedCoverage {
  table: EmbedTable;
  /** Rows with text to embed. */
  rows: number;
  /** Rows with a current vector for the configured model. */
  embedded: number;
}

/** Bound to one model at construction; every method works on that model only. */
export interface EmbeddingStore {
  readonly model?: string;
  /** Give waiting rows the vector of an already embedded identical text. Returns how many. */
  reuse(table: EmbedTable): Promise<number>;
  pending(table: EmbedTable, limit: number): Promise<EmbedJob[]>;
  put(table: EmbedTable, rows: Array<{ id: string; hash: string; vec: number[] }>): Promise<void>;
  coverage(): Promise<EmbedCoverage[]>;
  /** Drop vectors whose row is gone, and vectors of other models once this model's set is complete. */
  prune(): Promise<{ orphans: number; otherModels: number }>;
}

// ---------- the store ----------

export interface Store {
  readonly kind: string;
  /** Where it is connected, for doctor output. */
  readonly location: string;
  sessions: SessionStore;
  documents: DocumentStore;
  commits: CommitStore;
  search: SearchStore;
  views: ViewStore;
  patterns: PatternStore;
  backlog: BacklogStore;
  maintenance: MaintenanceStore;
  graph: GraphStore;
  jobs: JobStore;
  archive: ArchiveStore;
  toolCalls: ToolCallStore;
  embeddings: EmbeddingStore;
  close(): Promise<void>;
}
