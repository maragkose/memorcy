import type { ArchiveStore, ArchiveSnapshotInfo, ArchivedFile } from "../types.ts";
import { first, iso, json, rows, tx, type Db } from "./db.ts";

interface SnapshotRow {
  id: string;
  taken_at: Date;
  sources: string[];
  files: number;
  bytes_raw: number;
  bytes_new: number;
  new_chunks: number;
  seconds: number;
  errors: number;
}

const snapshot = (r: SnapshotRow): ArchiveSnapshotInfo => ({
  id: r.id,
  takenAt: iso(r.taken_at)!,
  sources: r.sources,
  files: r.files,
  bytesRaw: r.bytes_raw,
  bytesNew: r.bytes_new,
  newChunks: r.new_chunks,
  seconds: r.seconds,
  errors: r.errors,
});

export function pgArchive(db: Db): ArchiveStore {
  return {
    async recordSnapshot(info, files) {
      return tx(db, async (c) => {
        await c.query(
          `INSERT INTO archive_snapshot (id, taken_at, sources, files, bytes_raw, bytes_new, new_chunks, seconds, errors)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
          [info.id, info.takenAt, info.sources, info.files, info.bytesRaw, info.bytesNew, info.newChunks, info.seconds, info.errors],
        );
        const incoming = `SELECT * FROM jsonb_to_recordset($1::jsonb)
          AS x(source text, path text, size bigint, mtime timestamptz, hash text, "sessionKey" text)`;
        const payload = json(files);
        const counts = await c.query<{ added: number; changed: number }>(
          `SELECT count(*) FILTER (WHERE a.source IS NULL)::int AS added,
                  count(*) FILTER (WHERE a.hash <> i.hash)::int AS changed
           FROM (${incoming}) i LEFT JOIN archive_file a USING (source, path)`,
          [payload],
        );
        await c.query(
          `INSERT INTO archive_file AS a (source, path, size, mtime, hash, session_key, first_seen, last_seen, last_snapshot)
           SELECT source, path, size, mtime, hash, "sessionKey", $2, $2, $3 FROM (${incoming}) i
           ON CONFLICT (source, path) DO UPDATE SET
             size = EXCLUDED.size, mtime = EXCLUDED.mtime, hash = EXCLUDED.hash, session_key = EXCLUDED.session_key,
             last_seen = EXCLUDED.last_seen, last_snapshot = EXCLUDED.last_snapshot, deleted_at = NULL,
             versions = a.versions + (a.hash <> EXCLUDED.hash)::int`,
          [payload, info.takenAt, info.id],
        );
        const del = await c.query(
          `UPDATE archive_file SET deleted_at = $1
           WHERE deleted_at IS NULL AND source = ANY($2) AND last_snapshot <> $3`,
          [info.takenAt, info.sources, info.id],
        );
        const { added, changed } = counts.rows[0]!;
        return { added, changed, deleted: del.rowCount ?? 0 };
      });
    },

    async forgetSnapshots(ids) {
      await db.query(`DELETE FROM archive_snapshot WHERE id = ANY($1)`, [ids]);
    },

    async files(filter) {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filter.sessionKey) where.push(`session_key = $${params.push(filter.sessionKey)}`);
      if (filter.source) where.push(`source = $${params.push(filter.source)}`);
      if (filter.deleted !== undefined) where.push(filter.deleted ? "deleted_at IS NOT NULL" : "deleted_at IS NULL");
      const list = await rows<Record<string, unknown>>(
        db,
        `SELECT * FROM archive_file ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY last_seen DESC, source, path LIMIT $${params.push(filter.limit ?? 500)}`,
        params,
      );
      return list.map(
        (r): ArchivedFile => ({
          source: r.source as string,
          path: r.path as string,
          size: r.size as number,
          mtime: iso(r.mtime)!,
          hash: r.hash as string,
          sessionKey: (r.session_key as string | undefined) ?? null,
          firstSeen: iso(r.first_seen)!,
          lastSeen: iso(r.last_seen)!,
          lastSnapshot: r.last_snapshot as string,
          ...(r.deleted_at ? { deletedAt: iso(r.deleted_at)! } : {}),
          versions: r.versions as number,
        }),
      );
    },

    async snapshots(limit = 50) {
      return (await rows<SnapshotRow>(db, `SELECT * FROM archive_snapshot ORDER BY taken_at DESC LIMIT $1`, [limit])).map(snapshot);
    },

    async summary() {
      const s = await first<{ snapshots: number; files: number; deleted: number; sessions: number; deleted_sessions: number }>(
        db,
        `SELECT (SELECT count(*) FROM archive_snapshot)::int AS snapshots,
                count(*)::int AS files,
                count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS deleted,
                count(DISTINCT session_key)::int AS sessions,
                (SELECT count(*) FROM (
                   SELECT session_key FROM archive_file WHERE session_key IS NOT NULL
                   GROUP BY session_key HAVING bool_and(deleted_at IS NOT NULL)) d)::int AS deleted_sessions
         FROM archive_file`,
      );
      const last = await first<SnapshotRow>(db, `SELECT * FROM archive_snapshot ORDER BY taken_at DESC LIMIT 1`);
      return {
        snapshots: s?.snapshots ?? 0,
        files: s?.files ?? 0,
        deleted: s?.deleted ?? 0,
        sessions: s?.sessions ?? 0,
        deletedSessions: s?.deleted_sessions ?? 0,
        ...(last ? { last: snapshot(last) } : {}),
      };
    },

    async deletedSessions() {
      return (
        await rows<{ session_key: string }>(
          db,
          `SELECT session_key FROM archive_file WHERE session_key IS NOT NULL
           GROUP BY session_key HAVING bool_and(deleted_at IS NOT NULL) ORDER BY session_key`,
        )
      ).map((r) => r.session_key);
    },

    async clear() {
      await db.query(`TRUNCATE archive_file, archive_snapshot`);
    },
  };
}
