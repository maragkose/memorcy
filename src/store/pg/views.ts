import { NODE_TABLES } from "../graph-path.ts";
import type { DecisionRow, DigestSession, SessionDetailRow, SessionLiteRow, ViewStore } from "../types.ts";
import { first, rows, type Db } from "./db.ts";

const FILES = (session: string) =>
  `coalesce((SELECT array_agg(f.path ORDER BY t.seq) FROM touched t JOIN file f ON f.id = t.file_id WHERE t.session_id = ${session}), '{}')`;
const DECISIONS = (session: string, fields: string[]) =>
  `coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(${fields.map((f) => `'${f}', d.${f}`).join(", ")})) ORDER BY d.seq)
             FROM decision d WHERE d.source_table = 'session' AND d.source_id = ${session}), '[]')`;

/** Row counts per logical table; `contains` and `decided` are foreign keys here, not tables. */
export const COUNT_SQL: Record<string, string> = {
  ...Object.fromEntries(
    ["project", "file", "document", "command", "prompt", "decision", "backlog_item", "commit", "pattern", "pattern_pref", "profile", "session",
      "about", "touched", "changed", "mentions", "links", "evidence", "ran"].map((t) => [t, `SELECT count(*) AS n FROM ${t}`]),
  ),
  contains: `SELECT count(*) AS n FROM prompt`,
  decided: `SELECT count(*) AS n FROM decision`,
  // Tables the counts report has always listed; nothing writes them.
  repo: `SELECT 0 AS n`,
  person: `SELECT 0 AS n`,
  tool_call: `SELECT 0 AS n`,
};

const NODE = new Set<string>(NODE_TABLES.filter((t) => !["repo", "person", "tool_call"].includes(t)));

export function pgViews(db: Db): ViewStore {
  return {
    async recentSessions(limit) {
      return rows<DigestSession>(
        db,
        `SELECT s.project, s.title, s.summary, s.started_at, s.pinned,
                ${FILES("s.id")} AS files,
                ${DECISIONS("s.id", ["text", "kind"])} AS decisions
         FROM session s
         WHERE s.status = 'ready'
         ORDER BY s.pinned DESC, s.started_at DESC NULLS LAST
         LIMIT $1`,
        [limit],
      );
    },

    async resumeSessions(project, limit) {
      return rows(
        db,
        `SELECT s.title, s.summary, s.started_at,
                ${FILES("s.id")} AS files,
                ${DECISIONS("s.id", ["text", "kind"])} AS decisions,
                coalesce((SELECT array_agg(p.text ORDER BY p.seq) FROM prompt p WHERE p.session_id = s.id), '{}') AS recent_prompts
         FROM session s
         WHERE s.project = $1 AND s.status = 'ready'
         ORDER BY s.started_at DESC NULLS LAST
         LIMIT $2`,
        [project, limit],
      );
    },

    async sessions() {
      return rows<SessionLiteRow>(db, `SELECT id, title, project, started_at, status FROM session ORDER BY started_at DESC NULLS LAST`);
    },

    async touched() {
      return rows<{ s: string; path: string }>(db, `SELECT t.session_id AS s, f.path FROM touched t JOIN file f ON f.id = t.file_id`);
    },

    async touchedByPaths(paths) {
      if (paths.length === 0) return [];
      return rows<{ s: string; path: string }>(
        db,
        `SELECT t.session_id AS s, f.path FROM touched t JOIN file f ON f.id = t.file_id WHERE f.path = ANY($1)`,
        [paths],
      );
    },

    async changedByPaths(paths) {
      if (paths.length === 0) return [];
      return rows<{ id: string; message: string; committed_at?: string; path: string }>(
        db,
        `SELECT c.id, c.message, c.committed_at, f.path
         FROM changed ch JOIN commit c ON c.id = ch.commit_id JOIN file f ON f.id = ch.file_id
         WHERE f.path = ANY($1)`,
        [paths],
      );
    },

    async sessionsByKeys(keys) {
      if (keys.length === 0) return [];
      return rows<{ id: string; title?: string; project?: string }>(db, `SELECT id, title, project FROM session WHERE id = ANY($1)`, [keys]);
    },

    async sessionDetail(key) {
      return first<SessionDetailRow>(
        db,
        `SELECT s.id, s.title, s.summary, s.project, s.started_at, s.status,
                ${FILES("s.id")} AS files,
                ${DECISIONS("s.id", ["text", "kind", "confidence"])} AS decisions,
                coalesce((SELECT jsonb_agg(jsonb_build_object('role', p.role, 'text', p.text) ORDER BY p.seq)
                          FROM prompt p WHERE p.session_id = s.id), '[]') AS prompts
         FROM session s WHERE s.id = $1`,
        [key],
      );
    },

    async sessionFiles(key) {
      const r = await first<{ project?: string; files: string[] }>(db, `SELECT s.project, ${FILES("s.id")} AS files FROM session s WHERE s.id = $1`, [key]);
      return r ? { project: r.project, files: r.files } : null;
    },

    async recentTouches(days) {
      return rows<{ key: string; project?: string; at?: Date; paths: string[] }>(
        db,
        `SELECT s.id AS key, s.project, coalesce(s.ended_at, s.started_at) AS at, ${FILES("s.id")} AS paths
         FROM session s
         WHERE coalesce(s.ended_at, s.started_at) > now() - make_interval(days => $1)`,
        [Math.floor(days)],
      );
    },

    async decisions() {
      return rows<DecisionRow>(
        db,
        `SELECT d.text, d.kind, d.confidence, d.source_id AS session,
                coalesce(s.title, doc.title) AS title, coalesce(s.project, doc.project) AS project, s.started_at
         FROM decision d
         LEFT JOIN session s ON d.source_table = 'session' AND s.id = d.source_id
         LEFT JOIN document doc ON d.source_table = 'document' AND doc.id = d.source_id
         ORDER BY s.started_at DESC NULLS LAST`,
      );
    },

    async counts(tables) {
      const bad = tables.filter((t) => !COUNT_SQL[t]);
      if (bad.length) throw new Error(`unknown table: ${bad.join(", ")}`);
      const out: Record<string, number> = {};
      for (const t of tables) out[t] = (await first<{ n: number }>(db, COUNT_SQL[t]!))?.n ?? 0;
      return out;
    },

    async node(ref) {
      if (!NODE.has(ref.table)) return null;
      return first<Record<string, unknown>>(db, `SELECT * FROM ${ref.table} WHERE id = $1`, [ref.id]);
    },
  };
}
