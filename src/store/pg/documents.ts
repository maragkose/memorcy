import { slugify } from "../../core/graph.ts";
import type { DocumentListRow, DocumentRow, DocumentStore, DocumentUpsert } from "../types.ts";
import { first, iso, json, relateProject, rows, tx, type Db } from "./db.ts";

export function pgDocuments(db: Db): DocumentStore {
  return {
    async upsert(d: DocumentUpsert) {
      // Only provided fields are written; the rest keep their stored values.
      const cols: Record<string, unknown> = { id: d.path, path: d.path };
      if (d.corpus) cols.corpus = d.corpus;
      if (d.title !== undefined) cols.title = d.title;
      if (d.content !== undefined) cols.content = d.content;
      if (d.project) cols.project = d.project;
      if (d.ext) cols.ext = d.ext;
      if (d.bytes !== undefined) cols.bytes = d.bytes;
      if (d.mtime) cols.source_mtime = d.mtime;
      if (d.tags?.length) cols.tags = d.tags;
      if (d.headings?.length) cols.headings = d.headings;
      if (d.frontmatter && Object.keys(d.frontmatter).length) cols.frontmatter = json(d.frontmatter);
      const names = Object.keys(cols);
      const updates = names.filter((n) => n !== "id").map((n) => `${n} = EXCLUDED.${n}`);
      await db.query(
        `INSERT INTO document (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})
         ON CONFLICT (id) DO UPDATE SET ${updates.join(", ")}`,
        Object.values(cols),
      );
      if (d.project) await relateProject(db, "document", d.path, slugify(d.project));
    },

    async setChunks(path, chunks) {
      await tx(db, async (c) => {
        await c.query(`DELETE FROM document_chunk WHERE document_id = $1`, [path]);
        if (chunks.length === 0) return;
        await c.query(
          `INSERT INTO document_chunk (id, document_id, ordinal, heading, text)
           SELECT $1 || '#' || o, $1, o, h, t FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS x(h, t, o)`,
          [path, chunks.map((k) => k.heading ?? null), chunks.map((k) => k.text)],
        );
      });
    },

    async clearDerived(path) {
      await tx(db, async (c) => {
        await c.query(`DELETE FROM decision WHERE source_table = 'document' AND source_id = $1`, [path]);
        await c.query(`DELETE FROM mentions WHERE document_id = $1`, [path]);
        await c.query(`DELETE FROM links WHERE src_id = $1`, [path]);
        await c.query(`DELETE FROM about WHERE src_table = 'document' AND src_id = $1`, [path]);
      });
    },

    async relateMentions(path, candidates) {
      if (candidates.length === 0) return;
      await db.query(
        `INSERT INTO mentions (document_id, file_id)
         SELECT DISTINCT $1, f.id FROM unnest($2::text[]) AS c(p)
         JOIN file f ON f.path = c.p OR right(f.path, length(c.p) + 1) = '/' || c.p
         ON CONFLICT DO NOTHING`,
        [path, candidates],
      );
    },

    async relateLinks(path, targets, project) {
      if (targets.length === 0) return;
      await db.query(
        `INSERT INTO links (src_id, dst_id)
         SELECT DISTINCT $1, x.id FROM unnest($2::text[]) AS t(base)
         CROSS JOIN LATERAL (
           SELECT id FROM document
           WHERE id <> $1
             AND (lower(coalesce(title, '')) = lower(t.base)
                  OR right(lower(path), length(t.base) + 1) = '/' || lower(t.base)
                  OR right(lower(path), length(t.base) + 4) = '/' || lower(t.base) || '.md')
             AND ($3::text IS NULL OR project = $3)
           LIMIT 3
         ) x
         ON CONFLICT DO NOTHING`,
        [path, targets, project ?? null],
      );
    },

    async mtimes() {
      const map = new Map<string, string | null>();
      for (const r of await rows<{ path: string; source_mtime?: Date }>(db, `SELECT path, source_mtime FROM document`)) {
        map.set(r.path, iso(r.source_mtime ?? null));
      }
      return map;
    },

    async paths() {
      return (await rows<{ path: string }>(db, `SELECT path FROM document`)).map((r) => r.path);
    },

    async deleteByPaths(paths) {
      if (paths.length === 0) return;
      await tx(db, async (c) => {
        await c.query(`DELETE FROM about WHERE src_table = 'document' AND src_id = ANY($1)`, [paths]);
        await c.query(`DELETE FROM embedding WHERE owner_table = 'document' AND owner_id = ANY($1)`, [paths]);
        await c.query(`DELETE FROM document WHERE id = ANY($1)`, [paths]);
      });
    },

    async heads() {
      return rows<{ path?: string; title?: string; project?: string }>(db, `SELECT path, title, project FROM document`);
    },

    async contentHead(path, chars) {
      const r = await first<{ head: string }>(db, `SELECT left(coalesce(content, ''), $2) AS head FROM document WHERE path = $1`, [path, chars]);
      return r?.head ?? "";
    },

    async list(opts) {
      return rows<DocumentListRow>(
        db,
        `SELECT path, title, project, ext, bytes, source_mtime, corpus, tags, pinned
         FROM document
         WHERE corpus = $1
           AND ($2::text IS NULL OR project = $2)
           AND ($3 = '' OR strpos(lower(path), $3) > 0 OR strpos(lower(coalesce(title, '')), $3) > 0)
         LIMIT $4`,
        [opts.corpus, opts.project ?? null, opts.q, opts.limit],
      );
    },

    async get(pathOrKey) {
      return first<DocumentRow>(
        db,
        `SELECT path, title, content, project, ext, bytes, source_mtime, corpus, tags, headings
         FROM document WHERE path = $1 OR id = $1 LIMIT 1`,
        [pathOrKey],
      );
    },

    async byProject(project, limit) {
      return rows<{ id: string; title?: string; project?: string }>(
        db,
        `SELECT id, coalesce(title, path) AS title, project FROM document WHERE project = $1 LIMIT $2`,
        [project, limit],
      );
    },
  };
}
