import type { SessionStatus } from "../../core/types.ts";
import { slugify } from "../../core/graph.ts";
import { log } from "../../core/log.ts";
import type { DecisionInput, NodeRef, SessionContent, SessionKey, SessionRow, SessionStore, SessionUpsert } from "../types.ts";
import { first, iso, relateProject, rows, tx, type Db } from "./db.ts";

export function pgSessions(db: Db): SessionStore {
  const clearContent = async (key: SessionKey): Promise<void> => {
    await tx(db, async (c) => {
      await c.query(`DELETE FROM prompt WHERE session_id = $1`, [key]);
      await c.query(`DELETE FROM touched WHERE session_id = $1`, [key]);
      await c.query(`DELETE FROM decision WHERE source_table = 'session' AND source_id = $1`, [key]);
      await c.query(`DELETE FROM ran WHERE session_id = $1`, [key]);
    });
  };

  return {
    async upsertProject(name) {
      await db.query(
        `INSERT INTO project (name, slug) VALUES ($1, $2) ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name`,
        [name, slugify(name)],
      );
    },

    async knownProjects(candidates) {
      if (candidates.length === 0) return [];
      return (await rows<{ slug: string }>(db, `SELECT slug FROM project WHERE slug = ANY($1)`, [candidates])).map((r) => r.slug);
    },

    async projectSlugs() {
      return (await rows<{ slug: string }>(db, `SELECT slug FROM project`)).map((r) => r.slug);
    },

    async deleteProjects(slugs) {
      if (slugs.length === 0) return;
      await db.query(`DELETE FROM project WHERE slug = ANY($1)`, [slugs]);
    },

    async upsert(s: SessionUpsert) {
      const key = `${s.tool}::${s.sessionId}`;
      // Absent optional fields keep their stored value.
      await db.query(
        `INSERT INTO session (id, tool, external_id, project, title, started_at, source_mtime, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ingesting')
         ON CONFLICT (id) DO UPDATE SET
           status = 'ingesting',
           tool = EXCLUDED.tool,
           external_id = EXCLUDED.external_id,
           project = EXCLUDED.project,
           title = coalesce(EXCLUDED.title, session.title),
           started_at = coalesce(EXCLUDED.started_at, session.started_at),
           source_mtime = coalesce(EXCLUDED.source_mtime, session.source_mtime)`,
        [key, s.tool, s.sessionId, s.project, s.title || null, s.startedAt || null, s.mtime || null],
      );
      await db.query(`UPDATE prompt SET project = $2 WHERE session_id = $1 AND project IS DISTINCT FROM $2`, [key, s.project]);
      await db.query(
        `UPDATE decision SET project = $2 WHERE source_table = 'session' AND source_id = $1 AND project IS DISTINCT FROM $2`,
        [key, s.project],
      );
      await relateProject(db, "session", key, slugify(s.project));
      return key;
    },

    async exists(key) {
      return Boolean(await first(db, `SELECT 1 AS x FROM session WHERE id = $1`, [key]));
    },

    async mtimes() {
      const map = new Map<SessionKey, string | null>();
      const sql = `SELECT id, CASE WHEN status <> 'ingesting' THEN source_mtime END AS source_mtime FROM session`;
      for (const r of await rows<{ id: string; source_mtime?: Date }>(db, sql)) {
        map.set(r.id, iso(r.source_mtime ?? null));
      }
      return map;
    },

    async list() {
      const out = await rows<{ tool: string; external_id: string; project?: string }>(db, `SELECT tool, external_id, project FROM session`);
      return out.map((r): SessionRow => ({ tool: r.tool, externalId: r.external_id, project: r.project }));
    },

    clearContent,

    async clearCommands(key) {
      await db.query(`DELETE FROM ran WHERE session_id = $1`, [key]);
    },

    async delete(key) {
      await clearContent(key);
      await tx(db, async (c) => {
        await c.query(`DELETE FROM about WHERE src_table = 'session' AND src_id = $1`, [key]);
        await c.query(`DELETE FROM evidence WHERE dst_table = 'session' AND dst_id = $1`, [key]);
        await c.query(`DELETE FROM embedding WHERE owner_table = 'session' AND owner_id = $1`, [key]);
        await c.query(`DELETE FROM session WHERE id = $1`, [key]);
      });
    },

    async addPrompt(key, p) {
      await db.query(
        `INSERT INTO prompt (session_id, project, role, text, ts) SELECT id, project, $2, $3, $4 FROM session WHERE id = $1`,
        [key, p.role, p.text, p.ts || null],
      );
    },

    async addCommand(key, text) {
      await db.query(
        `WITH c AS (
           INSERT INTO command (text) VALUES ($2) ON CONFLICT (text) DO UPDATE SET text = EXCLUDED.text RETURNING id
         )
         INSERT INTO ran (session_id, command_id) SELECT $1, id FROM c`,
        [key, text],
      );
    },

    async touchFile(key, path, op) {
      await db.query(
        `WITH f AS (
           INSERT INTO file (path) VALUES ($2) ON CONFLICT (path) DO UPDATE SET path = EXCLUDED.path RETURNING id
         )
         INSERT INTO touched (session_id, file_id, op) SELECT $1, id, $3 FROM f`,
        [key, path, op],
      );
    },

    async addDecision(owner: NodeRef, d: DecisionInput) {
      await db.query(
        `INSERT INTO decision (source_table, source_id, project, text, kind, confidence)
         VALUES ($1, $2, (SELECT project FROM session WHERE $1 = 'session' AND id = $2), $3, $4, $5)`,
        [owner.table, owner.id, d.text, d.kind ?? "note", d.confidence ?? 0.5],
      );
    },

    async setStatus(key, status: SessionStatus) {
      await db.query(`UPDATE session SET status = $2 WHERE id = $1`, [key, status]);
    },

    async claimRaw(key) {
      const res = await db.query(`UPDATE session SET status = 'enriching' WHERE id = $1 AND status = 'raw'`, [key]);
      return res.rowCount === 1;
    },

    async setSummary(key, s) {
      await db.query(
        `UPDATE session SET summary = $2, status = 'ready', title = coalesce($3, title) WHERE id = $1`,
        [key, s.summary, s.title || null],
      );
    },

    async content(key) {
      const r = await first<{
        external_id: string;
        title?: string;
        project?: string;
        prompts: Array<{ role: string; text: string }>;
        files: string[];
        commands: string[];
      }>(
        db,
        `SELECT s.external_id, s.title, s.project,
                coalesce((SELECT jsonb_agg(jsonb_build_object('role', p.role, 'text', p.text) ORDER BY p.seq)
                          FROM prompt p WHERE p.session_id = s.id), '[]') AS prompts,
                coalesce((SELECT array_agg(f.path ORDER BY t.seq)
                          FROM touched t JOIN file f ON f.id = t.file_id WHERE t.session_id = s.id), '{}') AS files,
                coalesce((SELECT array_agg(c.text ORDER BY r.seq)
                          FROM ran r JOIN command c ON c.id = r.command_id WHERE r.session_id = s.id), '{}') AS commands
         FROM session s WHERE s.id = $1`,
        [key],
      );
      if (!r) return null;
      const out: SessionContent = {
        externalId: r.external_id,
        title: r.title,
        project: r.project,
        prompts: r.prompts,
        files: r.files,
        commands: r.commands,
      };
      return out;
    },

    async rawKeys() {
      return (await rows<{ id: string }>(db, `SELECT id FROM session WHERE status = 'raw'`)).map((r) => r.id);
    },

    async filePaths() {
      return (await rows<{ path: string }>(db, `SELECT path FROM file`)).map((r) => r.path);
    },

    async referencedFilePaths() {
      const out = await rows<{ path: string }>(
        db,
        `SELECT f.path FROM file f
         WHERE EXISTS (SELECT 1 FROM touched t WHERE t.file_id = f.id)
            OR EXISTS (SELECT 1 FROM changed c WHERE c.file_id = f.id)
            OR EXISTS (SELECT 1 FROM mentions m WHERE m.file_id = f.id)`,
      );
      return out.map((r) => r.path);
    },

    async deleteFiles(paths) {
      if (paths.length === 0) return;
      await db.query(`DELETE FROM file WHERE path = ANY($1)`, [paths]);
      log.debug(`deleted ${paths.length} unreferenced file node(s)`);
    },
  };
}
