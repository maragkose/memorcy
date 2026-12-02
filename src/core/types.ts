/**
 * Common domain types shared across adapters, ingestion, enrichment, and serving.
 *
 * The `RawEvent` is the normalization boundary: every SourceAdapter emits a stream
 * of RawEvents, and the normalizer turns those into graph node/edge mutations.
 */

export type Actor = "user" | "assistant" | "system" | "tool";

export type EventKind =
  | "prompt"
  | "response"
  | "edit"
  | "command"
  | "tool_call"
  | "meta";

export type RefKind = "file" | "command" | "repo" | "tool" | "project";

export interface EventRef {
  kind: RefKind;
  value: string; // e.g. file path, command text, repo remote
  meta?: Record<string, unknown>;
}

/** The single normalized unit produced by every adapter. */
export interface RawEvent {
  tool: string; // 'cursor' | 'claude' | ...
  project: string; // project slug/name
  sessionId: string; // adapter-stable session id
  ts: string; // ISO timestamp
  actor: Actor;
  kind: EventKind;
  text?: string;
  refs?: EventRef[];
  raw?: unknown; // original payload, kept for reprocessing
  /** Set when kind is "tool_call". */
  call?: ToolCallEvent;
}

/** One tool call with its result, as the tool recorded it. */
export interface ToolCallEvent {
  callId: string;
  name: string;
  args: unknown;
  result?: unknown;
  isError: boolean;
  /** Where the original lives, e.g. `{ source: "cursor-chats", path, blob }`; archive source ids. */
  ref?: Record<string, string | number>;
}

/** A discovered session before its events are read. */
export interface SessionRef {
  tool: string;
  project: string;
  sessionId: string;
  sourcePath: string;
  startedAt?: string;
  title?: string;
  mtime?: string; // newest last-modified (ISO) across the session's files; drives incremental sync
  /** Other files the adapter reads for this session, by role (e.g. `chatDb`). */
  sidecars?: Record<string, string>;
}

/** A discovered standalone note/file (not an AI session). */
export interface DocRef {
  path: string;
  title?: string;
  project?: string;
  ext: string;
  bytes: number;
  mtime: string; // ISO
}

export type SessionStatus = "ingesting" | "raw" | "enriching" | "ready" | "error";

export interface SessionSummary {
  summary: string;
  title?: string;
  decisions: Array<{
    text: string;
    kind: string;
    confidence: number;
  }>;
}

export interface SessionForSummary {
  sessionId: string;
  title?: string;
  project?: string;
  prompts: Array<{ actor: Actor; text: string }>;
  files: string[];
  commands: string[];
  /** Failed tool calls, when MEM_PATTERNS_TOOLS is on. */
  failures?: string[];
}

/** Compact search hit returned to callers/MCP (token-efficient). */
export interface SearchHit {
  id: string;
  type: string; // table name: session | prompt | decision | ...
  title: string;
  ts?: string;
  project?: string;
  score: number;
  /** The matching part of a long row, such as the best note chunk of a document. */
  snippet?: string;
  /** Which engine found the hit: keyword search, vector search, or both. */
  via?: "bm25" | "vector" | "both";
}
