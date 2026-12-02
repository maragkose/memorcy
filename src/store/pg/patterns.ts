import type { EvidenceRecord, NodeRef, PatternEvidenceInput, PatternRecord, PatternRow, PatternStore, ToolOutcome } from "../types.ts";
import { first, json, rows, tx, type Db } from "./db.ts";

type Ided = { id?: string };
const refs = (table: string, list: unknown): Array<Record<string, unknown> & { id?: NodeRef }> =>
  (Array.isArray(list) ? (list as Array<Record<string, unknown> & Ided>) : []).map((r) => ({
    ...r,
    id: r.id ? { table, id: r.id } : undefined,
  }));

export function pgPatterns(db: Db): PatternStore {
  return {
    async clear() {
      await tx(db, async (c) => {
        await c.query(`DELETE FROM evidence`);
        await c.query(`DELETE FROM pattern`);
      });
    },

    async upsert(p: PatternRecord, evidence: NodeRef[]) {
      const row = await first<{ id: string }>(
        db,
        `INSERT INTO pattern (kind, key, label, action, symbol, score, support, scope, muted, pinned, first_seen, last_seen, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
         ON CONFLICT (key) DO UPDATE SET
           kind = EXCLUDED.kind, label = EXCLUDED.label, action = EXCLUDED.action, symbol = EXCLUDED.symbol,
           score = EXCLUDED.score, support = EXCLUDED.support, scope = EXCLUDED.scope,
           muted = EXCLUDED.muted, pinned = EXCLUDED.pinned,
           first_seen = coalesce(EXCLUDED.first_seen, pattern.first_seen),
           last_seen = coalesce(EXCLUDED.last_seen, pattern.last_seen),
           updated_at = now()
         RETURNING id`,
        [
          p.kind, p.key, p.label, p.action ?? p.label, p.symbol ?? "→", p.score, p.support, p.scope ?? "*",
          p.muted === true, p.pinned === true, p.firstSeen || null, p.lastSeen || null,
        ],
      );
      if (!row || evidence.length === 0) return;
      await db.query(
        `INSERT INTO evidence (pattern_id, dst_table, dst_id) SELECT $1, t, i FROM unnest($2::text[], $3::text[]) AS e(t, i)
         ON CONFLICT DO NOTHING`,
        [row.id, evidence.map((e) => e.table), evidence.map((e) => e.id)],
      );
    },

    async list(filter) {
      return rows<PatternRow>(
        db,
        `SELECT kind, key, label, action, score, support, symbol, scope, muted, pinned
         FROM pattern
         WHERE ($1::text IS NULL OR kind = $1) AND ($2 OR NOT muted) AND scope = $3`,
        [filter.kind ?? null, filter.includeMuted, filter.scope],
      );
    },

    async countScoped() {
      return (await first<{ n: number }>(db, `SELECT count(*) AS n FROM pattern WHERE scope <> '*' AND NOT muted`))?.n ?? 0;
    },

    async support(key) {
      return (await first<{ support: number }>(db, `SELECT support FROM pattern WHERE key = $1`, [key]))?.support ?? 0;
    },

    async evidence(key) {
      return rows<EvidenceRecord>(
        db,
        `SELECT e.dst_table AS type, e.dst_id AS id,
                coalesce(s.title, s.summary, c.message, d.text, cm.text, '') AS title,
                coalesce(s.started_at, c.committed_at) AS ts,
                coalesce(s.project, c.project) AS project
         FROM evidence e
         JOIN pattern p ON p.id = e.pattern_id
         LEFT JOIN session s ON e.dst_table = 'session' AND s.id = e.dst_id
         LEFT JOIN commit c ON e.dst_table = 'commit' AND c.id = e.dst_id
         LEFT JOIN decision d ON e.dst_table = 'decision' AND d.id = e.dst_id
         LEFT JOIN command cm ON e.dst_table = 'command' AND cm.id = e.dst_id
         WHERE p.key = $1 AND coalesce(s.id, c.id, d.id, cm.id) IS NOT NULL`,
        [key],
      );
    },

    async decisionSessions(decisionIds) {
      if (decisionIds.length === 0) return [];
      return rows<{ did: string; session: string; project?: string }>(
        db,
        `SELECT d.id AS did, s.id AS session, s.project
         FROM decision d JOIN session s ON s.id = d.source_id
         WHERE d.source_table = 'session' AND d.id = ANY($1)`,
        [decisionIds],
      );
    },

    async setProfile(data, scope) {
      const id = !scope || scope === "*" ? "current" : scope;
      await db.query(
        `INSERT INTO profile (id, data, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [id, json(data)],
      );
    },

    async profile() {
      return (await first<{ data: unknown }>(db, `SELECT data FROM profile WHERE id = 'current'`))?.data ?? null;
    },

    async toolOutcomes() {
      // Exit codes as Cursor (`Exit code: N`) and Copilot CLI (`<exited with exit code N>`) print them; see exitCode() in ingest/tools.ts.
      return rows<ToolOutcome>(
        db,
        `SELECT session, project, ts, tool, args, failed, CASE WHEN failed THEN left(result, 4000) END AS result
         FROM (SELECT session_id AS session, project, ts, tool, args_text AS args, result,
                      is_error OR coalesce(substring(result from 'Exit code: (\\d+)'), substring(result from '<exited with exit code (\\d+)>'), '0') <> '0' AS failed
               FROM tool_call) t`,
      );
    },

    async loadEvidence(withPrompts) {
      const prompts = withPrompts
        ? `, coalesce((SELECT array_agg(p.text ORDER BY p.seq) FROM prompt p WHERE p.session_id = s.id), '{}') AS prompts`
        : "";
      const sessions = await rows<Record<string, unknown> & { id: string }>(
        db,
        `SELECT s.id, s.started_at AS ts, s.project,
                coalesce((SELECT array_agg(f.path ORDER BY t.seq) FROM touched t JOIN file f ON f.id = t.file_id WHERE t.session_id = s.id), '{}') AS files,
                coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'text', c.text) ORDER BY r.seq)
                          FROM ran r JOIN command c ON c.id = r.command_id WHERE r.session_id = s.id), '[]') AS commands,
                coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', d.id, 'text', d.text, 'kind', d.kind)) ORDER BY d.seq)
                          FROM decision d WHERE d.source_table = 'session' AND d.source_id = s.id), '[]') AS decisions
                ${prompts}
         FROM session s WHERE s.status = 'ready'`,
      );
      const commits = await rows<Record<string, unknown> & { id: string }>(
        db,
        `SELECT c.id, c.committed_at AS ts, c.project, c.message,
                coalesce((SELECT array_agg(f.path) FROM changed ch JOIN file f ON f.id = ch.file_id WHERE ch.commit_id = c.id), '{}') AS files
         FROM commit c`,
      );
      const documents = await rows<Record<string, unknown>>(
        db,
        `SELECT doc.project,
                coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', d.id, 'text', d.text, 'kind', d.kind)) ORDER BY d.seq)
                          FROM decision d WHERE d.source_table = 'document' AND d.source_id = doc.id), '[]') AS decisions
         FROM document doc`,
      );
      return {
        sessions: sessions.map((s) => ({
          ...s,
          id: { table: "session", id: s.id },
          commands: refs("command", s.commands),
          decisions: refs("decision", s.decisions),
        })),
        commits: commits.map((c) => ({ ...c, id: { table: "commit", id: c.id } })),
        documents: documents.map((d) => ({ ...d, decisions: refs("decision", d.decisions) })),
      } as PatternEvidenceInput;
    },

    async prefs() {
      return rows<{ key: string; state?: string; action?: string }>(db, `SELECT key, state, action FROM pattern_pref`);
    },

    async deletePref(key) {
      await db.query(`DELETE FROM pattern_pref WHERE key = $1`, [key]);
    },

    async upsertPref(key, state, action) {
      const setAction = action !== undefined ? ", action = EXCLUDED.action" : "";
      await db.query(
        `INSERT INTO pattern_pref (key, state, action, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (key) DO UPDATE SET state = EXCLUDED.state, updated_at = now()${setAction}`,
        [key, state, action ?? null],
      );
    },

    async applyPref(key, flags, withScopes) {
      await db.query(
        `UPDATE pattern SET muted = $2, pinned = $3 WHERE key = $1 OR ($4 AND starts_with(key, $1 || '@'))`,
        [key, flags.muted, flags.pinned, withScopes],
      );
    },
  };
}
