/**
 * Claimable work items. Decisions stay the extraction log. This table is the
 * thing an agent picks up and moves.
 */
import path from "node:path";
import type { BacklogStaleRow, Store } from "../store/index.ts";
import { canonicalRepo, gitRootFor, slugForPath } from "./repos.ts";

export type BacklogKind = "task" | "idea" | "proposal" | "rfc" | "plan" | "spec" | "activity";
export type BacklogStatus = "open" | "in_progress" | "done" | "dropped";

export const BACKLOG_KINDS: BacklogKind[] = ["task", "idea", "proposal", "rfc", "plan", "spec", "activity"];
export const BACKLOG_STATUSES: BacklogStatus[] = ["open", "in_progress", "done", "dropped"];

const DOC_KINDS = ["rfc", "proposal", "plan", "spec", "idea"] as const;
export type DocBacklogKind = (typeof DOC_KINDS)[number];

const NEXT: Record<BacklogStatus, BacklogStatus[]> = {
  open: [],
  in_progress: ["done", "dropped", "open"],
  done: ["open"],
  dropped: ["open"],
};

export interface BacklogItem {
  id: string;
  text: string;
  kind: BacklogKind;
  status: BacklogStatus;
  project?: string;
  topic: string;
  source_table: string;
  source_id: string;
  source_present: boolean;
  claimed_by?: string;
  updated_at?: string;
  /** Status line the file itself declares, e.g. `draft` or `in progress`. */
  doc_status?: string;
}

export interface BacklogUpsert {
  text: string;
  kind: BacklogKind;
  project?: string;
  path?: string;
  source_table?: string;
  source_id?: string;
  doc_status?: string;
}

/**
 * Where a document row belongs. Inside a git repo the identity is the repo
 * topic plus the path inside the repo, so moving the clone keeps the row and
 * its claim. Outside a repo it falls back to the absolute path.
 */
export function docIdentity(filePath: string, project?: string): { fingerprint: string; project?: string; relPath?: string } {
  const root = gitRootFor(filePath);
  if (!root) return { fingerprint: fingerprintFor({ path: filePath }), project };
  const slug = slugForPath(root);
  const relPath = path.relative(root, path.resolve(filePath)).split(path.sep).join("/");
  return { fingerprint: `doc:${canonicalRepo(slug)}:${relPath}`, project: slug, relPath };
}

const STATUS_LINE = [
  /^\s*[-*]?\s*\*\*status:?\*\*:?\s*([^\n|]+)/im,
  /^\s*[-*]?\s*Status:\s*([^\n|]+)/m,
  /^\|\s*\**status\**\s*\|\s*([^|\n]+)\|/im,
];

/** `status:` in frontmatter, then a bold or capitalised Status line, or a two-column table row. */
export function docStatusFrom(content: string): string | undefined {
  const front = content.match(/^---\n([\s\S]*?)\n---/)?.[1];
  const head = content.split("\n").slice(0, 60).join("\n");
  const candidates = [front?.match(/^status:\s*["']?([^"'\n]+)/im)?.[1]];
  for (const re of STATUS_LINE) candidates.push(head.match(re)?.[1]);
  for (const raw of candidates) {
    if (!raw) continue;
    const value = raw.replace(/[*_`]/g, "").trim().toLowerCase().replace(/[.\s]+$/, "");
    if (value && value.length <= 40) return value;
  }
  return undefined;
}

/** Map what a file says about itself onto a backlog status. Unknown words suggest nothing. */
export function statusFromDoc(docStatus?: string): BacklogStatus | undefined {
  if (!docStatus) return undefined;
  if (/\b(in[ -]?progress|wip|active|implementing|in review|ongoing|started)\b/.test(docStatus)) return "in_progress";
  if (/\b(done|implemented|complete|completed|shipped|closed|merged|delivered)\b/.test(docStatus)) return "done";
  if (/\b(rejected|superseded|withdrawn|abandoned|obsolete|dropped|deprecated|cancell?ed)\b/.test(docStatus)) return "dropped";
  return undefined;
}

/**
 * Document rows use the path. Text rows use topic, kind, and the normalised
 * sentence so the same checkbox does not become a second item.
 */
export function fingerprintFor(input: { path?: string; topic?: string; kind?: string; text?: string }): string {
  if (input.path) return `doc:${input.path}`;
  const topic = input.topic || "unscoped";
  const kind = input.kind || "task";
  const text = (input.text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  return `text:${topic}\u001f${kind}\u001f${text}`;
}

/** First match on the lowercased title and path. Task and activity are never inferred. */
export function classifyBacklogDoc(input: { path?: string; title?: string }, skip: string[] = []): DocBacklogKind | null {
  const filePath = input.path ?? "";
  if (filePath.includes("node_modules") || filePath.includes("/.git/") || filePath.includes("/dist/")) return null;
  const lower = filePath.toLowerCase();
  if (skip.some((frag) => lower.includes(frag))) return null;
  const hay = `${input.title ?? ""} ${filePath}`.toLowerCase().trim();
  if (/(^|[\/_\s-])rfc([\s._-]|$)/.test(hay) || /rfc\d{3,}/.test(hay)) return "rfc";
  if (/\bproposal\b/.test(hay)) return "proposal";
  if (/(^|[\/])plan([\/]|$)/.test(hay) || /\bimplementation plan\b/.test(hay)) return "plan";
  if (/\bspec\b/.test(hay) || /\bspecification\b/.test(hay)) return "spec";
  if (/\bideas?\b/.test(hay)) return "idea";
  return null;
}

function asItem(row: Record<string, unknown> | undefined): BacklogItem | null {
  if (!row || typeof row.fingerprint !== "string") return null;
  return {
    id: row.fingerprint,
    text: String(row.text ?? ""),
    kind: row.kind as BacklogKind,
    status: row.status as BacklogStatus,
    project: typeof row.project === "string" ? row.project : undefined,
    topic: String(row.topic ?? "unscoped"),
    source_table: String(row.source_table ?? ""),
    source_id: String(row.source_id ?? ""),
    source_present: row.source_present !== false,
    claimed_by: typeof row.claimed_by === "string" ? row.claimed_by : undefined,
    updated_at: row.updated_at ? String(row.updated_at) : undefined,
    doc_status: typeof row.doc_status === "string" ? row.doc_status : undefined,
  };
}

export async function upsertBacklogItem(store: Store, item: BacklogUpsert): Promise<string> {
  const doc = item.path ? docIdentity(item.path, item.project) : undefined;
  const project = doc ? doc.project : item.project;
  const topic = canonicalRepo(project);
  const fingerprint = doc ? doc.fingerprint : fingerprintFor({ topic, kind: item.kind, text: item.text });
  await store.backlog.upsert({
    fingerprint,
    text: item.text,
    kind: item.kind,
    topic,
    project,
    source_table: item.source_table ?? "",
    source_id: item.source_id ?? "",
    rel_path: doc ? doc.relPath ?? null : undefined,
    doc_status: doc ? item.doc_status ?? null : undefined,
    isDocument: Boolean(doc),
  });
  return fingerprint;
}

/** Source disappeared or dropped a line. Status stays so a claim is not thrown away. */
export async function markSourceMissing(
  store: Store,
  sourceTable: string,
  sourceId: string,
  seenFingerprints: string[],
): Promise<void> {
  await store.backlog.markSourceMissing(sourceTable, sourceId, seenFingerprints);
}

function checkAgent(agent: string): string {
  const name = agent.trim();
  if (!name || name.length > 80) throw new Error("agent must be 1 to 80 characters");
  return name;
}

export async function claimBacklogItem(
  store: Store,
  opts: { agent: string; topic?: string; kind?: BacklogKind; fingerprint?: string },
): Promise<BacklogItem | null> {
  const agent = checkAgent(opts.agent);
  const candidates = await store.backlog.openCandidates({ fingerprint: opts.fingerprint, topic: opts.topic, kind: opts.kind }, 5);
  for (const fp of candidates) {
    const item = asItem((await store.backlog.claim(fp, agent)) ?? undefined);
    if (item) return item;
  }
  return null;
}

export async function setBacklogStatus(
  store: Store,
  fingerprint: string,
  status: BacklogStatus,
  agent: string,
): Promise<BacklogItem> {
  const name = checkAgent(agent);
  if (!BACKLOG_STATUSES.includes(status)) throw new Error(`unknown status ${status}`);
  const current = (await store.backlog.status(fingerprint)) as BacklogStatus | undefined;
  if (!current) throw new Error("backlog item not found");
  if (!NEXT[current]?.includes(status)) throw new Error(`cannot move ${current} to ${status}`);
  const item = asItem((await store.backlog.setStatus(fingerprint, current, status, name)) ?? undefined);
  if (!item) throw new Error("status changed before the update");
  return item;
}

export async function createBacklogItem(
  store: Store,
  input: { text: string; kind: BacklogKind; project?: string; agent: string },
): Promise<BacklogItem> {
  const text = input.text.trim();
  if (!text) throw new Error("text is required");
  if (!BACKLOG_KINDS.includes(input.kind)) throw new Error(`unknown kind ${input.kind}`);
  checkAgent(input.agent);
  const fingerprint = await upsertBacklogItem(store, {
    text,
    kind: input.kind,
    project: input.project,
    source_table: "",
    source_id: "",
  });
  const item = asItem((await store.backlog.get(fingerprint)) ?? undefined);
  if (!item) throw new Error("backlog item was not stored");
  return item;
}

export interface BackfillResult {
  removedTasks: number;
  documents: number;
  removedStale: number;
  keptMissing: number;
}

export async function backfillBacklog(store: Store, opts: { skip?: string[] } = {}): Promise<BackfillResult> {
  // Sentence and checkbox todos stay on the decision log. Drop any backlog
  // copies so the page is only RFC, proposal, plan, spec, and idea files.
  const removedTasks = await store.backlog.deleteScrapedTasks();

  const docs = await store.documents.heads();
  const seen = new Set<string>();
  let documents = 0;
  for (const doc of docs) {
    if (!doc.path) continue;
    const kind = classifyBacklogDoc({ path: doc.path, title: doc.title }, opts.skip);
    if (!kind) continue;
    const head = await store.documents.contentHead(doc.path, 4000);
    seen.add(await upsertBacklogItem(store, {
      text: doc.title || doc.path,
      kind,
      project: doc.project,
      path: doc.path,
      source_table: "document",
      source_id: doc.path,
      doc_status: docStatusFrom(head),
    }));
    documents++;
  }

  // Rows keyed by an old absolute path, a skipped path, or a file that is gone.
  // Nobody touched an open unclaimed row, so it goes. A claimed or finished
  // row keeps its history and only loses the present flag.
  const rows = await store.backlog.documentRows();
  const current = rows.filter((r) => seen.has(r.fingerprint));
  const drop: string[] = [];
  const keep: string[] = [];
  for (const row of rows.filter((r) => !seen.has(r.fingerprint))) {
    if (row.status === "open" && !row.claimed_by) {
      drop.push(row.fingerprint);
      continue;
    }
    const target = current.find((c) => c.status === "open" && movedTo(row.source_id, c));
    if (!target) {
      keep.push(row.fingerprint);
      continue;
    }
    await store.backlog.transfer(target.fingerprint, row);
    target.status = row.status;
    drop.push(row.fingerprint);
  }
  await store.backlog.delete(drop);
  await store.backlog.markMissing(keep);
  return { removedTasks, documents, removedStale: drop.length, keptMissing: keep.length };
}

/** Old absolute path ends in the same repo folder name and in-repo path as the current row. */
function movedTo(oldPath: string, current: BacklogStaleRow): boolean {
  if (!current.rel_path || !current.source_id.endsWith(`/${current.rel_path}`)) return false;
  const root = current.source_id.slice(0, -(current.rel_path.length + 1));
  return oldPath !== current.source_id && oldPath.endsWith(`/${path.basename(root)}/${current.rel_path}`);
}
