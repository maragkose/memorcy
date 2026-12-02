import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { MaintenanceStore, NodeRef } from "../types.ts";
import { first, rows, type Db } from "./db.ts";
import { COUNT_SQL } from "./views.ts";

const execFileAsync = promisify(execFile);
/** A bundled PostgreSQL (the `.run` package) needs its own libraries; `run.sh` sets `PG_LIB`. */
const run = (file: string, args: string[]) =>
  execFileAsync(file, args, process.env.PG_LIB
    ? { env: { ...process.env, LD_LIBRARY_PATH: [process.env.PG_LIB, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") } }
    : {});

/** Client tools from PATH, else the Debian/Ubuntu versioned directory. */
function pgTool(name: string): string {
  const versioned = path.join(process.env.PG_BIN ?? "/usr/lib/postgresql/18/bin", name);
  return fs.existsSync(versioned) ? versioned : name;
}

const CURATABLE = new Set(["session", "document"]);

function curatable(ref: NodeRef): string {
  if (!CURATABLE.has(ref.table)) throw new Error(`cannot curate ${ref.table} records`);
  return ref.table;
}

export function pgMaintenance(db: Db, url: string): MaintenanceStore {
  const count = async (sql: string): Promise<number> => (await first<{ n: number }>(db, sql))?.n ?? 0;

  return {
    backupExt: ".dump",

    async rebuildTextIndexes() {
      // An interrupted concurrent rebuild leaves an invalid `<index>_ccnew` behind.
      for (const r of await rows<{ name: string }>(db, `SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                                                          WHERE NOT i.indisvalid AND c.relname LIKE '%\\_ccnew%'`)) {
        await db.query(`DROP INDEX CONCURRENTLY IF EXISTS "${r.name}"`);
      }
      const indexes = await rows<{ name: string }>(
        db,
        `SELECT c.relname AS name FROM pg_class c JOIN pg_am am ON am.oid = c.relam
         WHERE am.amname = 'bm25' AND c.relnamespace = 'public'::regnamespace ORDER BY 1`,
      );
      const size = async (name: string) => count(`SELECT pg_relation_size('"${name}"'::regclass)::float8 AS n`);
      const out = [];
      for (const { name } of indexes) {
        const before = await size(name);
        const t = Date.now();
        await db.query(`REINDEX INDEX CONCURRENTLY "${name}"`);
        out.push({ index: name, before, after: await size(name), seconds: (Date.now() - t) / 1000 });
      }
      return out;
    },

    async count(table) {
      const sql = COUNT_SQL[table];
      if (!sql) throw new Error(`unknown table ${table}`);
      return count(sql);
    },

    async curated() {
      return {
        pinned_sessions: await count(`SELECT count(*) AS n FROM session WHERE pinned`),
        pinned_documents: await count(`SELECT count(*) AS n FROM document WHERE pinned`),
        tagged_sessions: await count(`SELECT count(*) AS n FROM session WHERE cardinality(coalesce(tags, '{}')) > 0`),
        tagged_documents: await count(`SELECT count(*) AS n FROM document WHERE cardinality(coalesce(tags, '{}')) > 0`),
        backlog_claimed: await count(`SELECT count(*) AS n FROM backlog_item WHERE claimed_by <> ''`),
      };
    },

    async setPinned(ref, pinned) {
      await db.query(`UPDATE ${curatable(ref)} SET pinned = $2 WHERE id = $1`, [ref.id, pinned]);
    },

    async addTags(ref, tags) {
      // Distinct, first occurrence wins, existing tags first.
      await db.query(
        `UPDATE ${curatable(ref)} SET tags = (
           SELECT array_agg(t ORDER BY o) FROM (
             SELECT t, min(o) AS o FROM unnest(coalesce(tags, '{}') || $2::text[]) WITH ORDINALITY AS u(t, o) GROUP BY t
           ) x)
         WHERE id = $1`,
        [ref.id, tags],
      );
    },

    async pinned() {
      return rows<{ type: string; title?: string; project?: string; tags?: string[] }>(
        db,
        `SELECT 'session' AS type, coalesce(title, summary, external_id) AS title, project, tags FROM session WHERE pinned
         UNION ALL
         SELECT 'document', coalesce(title, path), project, tags FROM document WHERE pinned`,
      );
    },

    async backup(file) {
      await run(pgTool("pg_dump"), ["--format=custom", `--file=${file}`, `--dbname=${url}`]);
    },

    async restore(file) {
      await run(pgTool("pg_restore"), ["--clean", "--if-exists", "--no-owner", `--dbname=${url}`, file]);
    },
  };
}
