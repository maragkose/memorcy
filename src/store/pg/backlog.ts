import type { BacklogStaleRow, BacklogStore, BacklogWrite } from "../types.ts";
import { first, rows, type Db } from "./db.ts";

export function pgBacklog(db: Db): BacklogStore {
  return {
    async upsert(row: BacklogWrite) {
      // Status, claim, and created_at belong to the row once it exists.
      const sets = [
        "text = EXCLUDED.text", "kind = EXCLUDED.kind", "topic = EXCLUDED.topic", "fingerprint = EXCLUDED.fingerprint",
        "source_table = EXCLUDED.source_table", "source_id = EXCLUDED.source_id", "source_present = true", "updated_at = now()",
      ];
      if (row.project) sets.push("project = EXCLUDED.project");
      if (row.isDocument) sets.push("rel_path = EXCLUDED.rel_path", "doc_status = EXCLUDED.doc_status");
      await db.query(
        `INSERT INTO backlog_item (id, fingerprint, text, kind, topic, project, source_table, source_id, rel_path, doc_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO UPDATE SET ${sets.join(", ")}`,
        [
          row.fingerprint.replace(/`/g, ""), row.fingerprint, row.text, row.kind, row.topic, row.project || null,
          row.source_table, row.source_id, row.isDocument ? row.rel_path ?? null : null, row.isDocument ? row.doc_status ?? null : null,
        ],
      );
    },

    async markSourceMissing(sourceTable, sourceId, keep) {
      await db.query(
        `UPDATE backlog_item SET source_present = false
         WHERE source_table = $1 AND source_id = $2 AND NOT (fingerprint = ANY($3))`,
        [sourceTable, sourceId, keep],
      );
    },

    async markMissingBySource(sourceTable, sourceIds) {
      if (sourceIds.length === 0) return;
      await db.query(`UPDATE backlog_item SET source_present = false WHERE source_table = $1 AND source_id = ANY($2)`, [sourceTable, sourceIds]);
    },

    async markMissing(fingerprints) {
      if (fingerprints.length === 0) return;
      await db.query(`UPDATE backlog_item SET source_present = false WHERE fingerprint = ANY($1)`, [fingerprints]);
    },

    async openCandidates(filter, limit) {
      const out = await rows<{ fingerprint: string }>(
        db,
        `SELECT fingerprint FROM backlog_item
         WHERE status = 'open'
           AND ($1::text IS NULL OR fingerprint = $1)
           AND ($2::text IS NULL OR topic = $2)
           AND ($3::text IS NULL OR kind = $3)
         ORDER BY created_at ASC
         LIMIT $4`,
        [filter.fingerprint ?? null, filter.topic ?? null, filter.kind ?? null, limit],
      );
      return out.map((r) => r.fingerprint);
    },

    async claim(fingerprint, agent) {
      return first<Record<string, unknown>>(
        db,
        `UPDATE backlog_item SET status = 'in_progress', claimed_by = $2, claimed_at = now(), updated_by = $2, updated_at = now()
         WHERE fingerprint = $1 AND status = 'open'
         RETURNING *`,
        [fingerprint, agent],
      );
    },

    async status(fingerprint) {
      return (await first<{ status: string }>(db, `SELECT status FROM backlog_item WHERE fingerprint = $1`, [fingerprint]))?.status;
    },

    async setStatus(fingerprint, from, to, agent) {
      const claim = to === "open" ? ", claimed_by = NULL, claimed_at = NULL" : "";
      return first<Record<string, unknown>>(
        db,
        `UPDATE backlog_item SET status = $3, updated_by = $4, updated_at = now()${claim}
         WHERE fingerprint = $1 AND status = $2
         RETURNING *`,
        [fingerprint, from, to, agent],
      );
    },

    async get(fingerprint) {
      return first<Record<string, unknown>>(db, `SELECT * FROM backlog_item WHERE fingerprint = $1`, [fingerprint]);
    },

    async deleteScrapedTasks() {
      const res = await db.query(`DELETE FROM backlog_item WHERE kind = 'task' AND source_table IN ('session', 'document')`);
      return res.rowCount ?? 0;
    },

    async documentRows() {
      return rows<BacklogStaleRow>(
        db,
        `SELECT fingerprint, status, claimed_by, claimed_at, updated_by, source_id, rel_path FROM backlog_item WHERE source_table = 'document'`,
      );
    },

    async transfer(target, from) {
      await db.query(
        `UPDATE backlog_item SET status = $2, claimed_by = $3, claimed_at = $4, updated_by = $5, updated_at = now()
         WHERE fingerprint = $1 AND status = 'open'`,
        [target, from.status, from.claimed_by ?? null, from.claimed_at ?? null, from.updated_by ?? null],
      );
    },

    async delete(fingerprints) {
      if (fingerprints.length === 0) return;
      await db.query(`DELETE FROM backlog_item WHERE fingerprint = ANY($1)`, [fingerprints]);
    },

    async byStatus(statuses) {
      return rows<Record<string, unknown>>(
        db,
        `SELECT fingerprint, text, kind, status, project, topic, source_table, source_id, source_present, claimed_by, updated_at, doc_status
         FROM backlog_item WHERE status = ANY($1)`,
        [statuses],
      );
    },

    async countByStatus() {
      const out = await rows<{ status: string; n: number }>(db, `SELECT status, count(*) AS n FROM backlog_item GROUP BY status`);
      return Object.fromEntries(out.map((r) => [r.status, r.n]));
    },
  };
}
