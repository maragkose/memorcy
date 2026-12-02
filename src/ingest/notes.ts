/**
 * Notes/document ingestion. Mirrors session backfill: idempotent upserts keyed by
 * path, incremental by mtime.
 *
 * Two corpora share the `document` table:
 *   - notes (`corpus = "note"`): Layer-1 vaults (`~/Notes`, plus extra dirs).
 *     Structure, decisions, wikilinks, mentions.
 *   - files (`corpus = "file"`): home-wide search index. Content only, no infer.
 */
import type { Config } from "../core/config.ts";
import type { DocRef } from "../core/types.ts";
import { NotesSource } from "../adapters/notes.ts";
import { parseNote, titleFromParsed } from "../adapters/note-parse.ts";
import { classifyBacklogDoc, docStatusFrom, markSourceMissing, upsertBacklogItem } from "../core/backlog.ts";
import { extractDecisions } from "../enrichment/deterministic.ts";
import { slugify } from "../core/graph.ts";
import type { Store } from "../store/index.ts";
import { log } from "../core/log.ts";
import { chunkMarkdown } from "../embed/chunk.ts";

export type DocCorpus = "note" | "file";

/** A plan, RFC, spec, proposal, or idea file is one backlog row. Checkbox lines stay on the decision log. */
async function syncBacklogDocument(
  store: Store,
  cfg: Config,
  input: { path: string; title?: string; project?: string; content: string },
): Promise<void> {
  const seen: string[] = [];
  const kind = classifyBacklogDoc({ path: input.path, title: input.title }, cfg.backlog.skip);
  if (kind) {
    seen.push(await upsertBacklogItem(store, {
      text: input.title || input.path,
      kind,
      project: input.project,
      path: input.path,
      source_table: "document",
      source_id: input.path,
      doc_status: docStatusFrom(input.content),
    }));
  }
  await markSourceMissing(store, "document", input.path, seen);
}

/**
 * Best-effort project slug for a note path: slugify each ancestor directory and
 * match against known project slugs (Cursor names projects by slugified path,
 * e.g. `/home/me/memorcy` -> `home-me-memorcy`). Returns the longest match.
 */
async function resolveProjectSlug(store: Store, filePath: string): Promise<string | undefined> {
  const cands: string[] = [];
  const parts = filePath.split("/").filter(Boolean);
  for (let i = parts.length - 1; i >= 1; i--) cands.push(slugify(parts.slice(0, i).join("-")));
  if (cands.length === 0) return undefined;
  const known = new Set(await store.sessions.knownProjects(cands));
  return cands.find((c) => known.has(c));
}

export interface NotesStats {
  scanned: number;
  updated: number;
}

export interface WriteDocumentOpts {
  corpus: DocCorpus;
  infer: boolean;
  wikilinks: boolean;
  mentions: boolean;
}

/** Read + upsert a single document. Layer-1 inference is notes-only. */
export async function writeDocument(
  store: Store,
  source: NotesSource,
  ref: DocRef,
  cfg: Config,
  opts?: WriteDocumentOpts,
): Promise<void> {
  const content = await source.read(ref);
  const flags: WriteDocumentOpts = opts ?? {
    corpus: "note",
    infer: cfg.notes.infer,
    wikilinks: cfg.notes.wikilinks,
    mentions: cfg.notes.mentions,
  };

  if (!flags.infer) {
    await store.documents.upsert({
      path: ref.path,
      title: ref.title,
      content,
      project: ref.project,
      ext: ref.ext,
      bytes: ref.bytes,
      mtime: ref.mtime,
      corpus: flags.corpus,
    });
    if (flags.corpus === "note") await store.documents.setChunks(ref.path, chunkMarkdown(content));
    await syncBacklogDocument(store, cfg, { path: ref.path, title: ref.title, project: ref.project, content });
    return;
  }

  const parsed = parseNote(content);
  const title = titleFromParsed(parsed.frontmatter, parsed.headings) ?? ref.title;
  const project = ref.project ?? (flags.mentions ? await resolveProjectSlug(store, ref.path) : undefined);

  await store.documents.clearDerived(ref.path);
  await store.documents.upsert({
    path: ref.path,
    title,
    content,
    project,
    ext: ref.ext,
    bytes: ref.bytes,
    mtime: ref.mtime,
    tags: parsed.tags,
    headings: parsed.headings,
    frontmatter: parsed.frontmatter,
    corpus: flags.corpus,
  });
  if (flags.corpus === "note") await store.documents.setChunks(ref.path, chunkMarkdown(content));

  const decisions = extractDecisions([{ actor: "user", text: parsed.body }]);
  const owner = { table: "document", id: ref.path };
  for (const d of decisions) await store.sessions.addDecision(owner, d);
  for (const t of parsed.tasks.open) await store.sessions.addDecision(owner, { text: t, kind: "todo", confidence: 0.7 });
  await syncBacklogDocument(store, cfg, { path: ref.path, title, project, content });

  // Bare basenames like "run.sh" match too many files across repos; only paths with a segment are linked.
  if (flags.mentions) await store.documents.relateMentions(ref.path, parsed.mentions.filter((c) => c.includes("/")));
  if (flags.wikilinks) await store.documents.relateLinks(ref.path, parsed.wikilinks, project);
}

/**
 * Index new/changed notes across configured vaults. Cheap enough for the daemon's
 * session poll; the first run indexes everything, later runs only touch changed files.
 */
export async function syncDocuments(
  store: Store,
  cfg: Config,
  source?: NotesSource,
): Promise<NotesStats> {
  const stats: NotesStats = { scanned: 0, updated: 0 };
  if (!cfg.notes.enabled) return stats;
  const src = source ?? new NotesSource(cfg, "notes");
  const seen = await store.documents.mtimes();
  for await (const ref of src.discover()) {
    stats.scanned++;
    const prev = seen.get(ref.path);
    const changed = prev === undefined || !prev || new Date(ref.mtime) > new Date(prev);
    if (!changed) continue;
    await writeDocument(store, src, ref, cfg, {
      corpus: "note",
      infer: cfg.notes.infer,
      wikilinks: cfg.notes.wikilinks,
      mentions: cfg.notes.mentions,
    });
    stats.updated++;
    if (stats.updated % 100 === 0) log.info(`notes: indexed ${stats.updated}...`);
  }
  if (stats.updated > 0) log.info(`notes sync: ${stats.updated}/${stats.scanned} documents updated`);
  return stats;
}

/** Home-wide file index: same walker, no Layer-1 inference, own slow timer. */
export async function syncFiles(
  store: Store,
  cfg: Config,
  source?: NotesSource,
): Promise<NotesStats> {
  const stats: NotesStats = { scanned: 0, updated: 0 };
  if (!cfg.files.enabled) return stats;
  const src = source ?? new NotesSource(cfg, "files");
  const seen = await store.documents.mtimes();
  for await (const ref of src.discover()) {
    stats.scanned++;
    const prev = seen.get(ref.path);
    const changed = prev === undefined || !prev || new Date(ref.mtime) > new Date(prev);
    if (!changed) continue;
    await writeDocument(store, src, ref, cfg, {
      corpus: "file",
      infer: false,
      wikilinks: false,
      mentions: false,
    });
    stats.updated++;
    if (stats.updated % 100 === 0) log.info(`files: indexed ${stats.updated}...`);
  }
  if (stats.updated > 0) log.info(`files sync: ${stats.updated}/${stats.scanned} documents updated`);
  return stats;
}
