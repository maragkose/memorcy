/** Apply `migrations/NNN_*.sql` in order, each once, under an advisory lock so concurrent processes don't race. */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { log } from "../../core/log.ts";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const LOCK = "hashtext('memorcy_migrate')";

function explain(version: string, err: unknown): Error {
  const msg = (err as Error).message ?? String(err);
  if (/pg_textsearch/.test(msg)) {
    return new Error(
      `pg_textsearch is not available (${msg}). Install postgresql-18-pg-textsearch and add ` +
        `shared_preload_libraries = 'pg_textsearch' to postgresql.conf.`,
    );
  }
  return new Error(`migration ${version} failed: ${msg}`);
}

export async function migrate(pool: pg.Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(${LOCK})`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const done = new Set((await client.query<{ version: string }>(`SELECT version FROM schema_migrations`)).rows.map((r) => r.version));
    const files = (await fs.readdir(DIR)).filter((f) => /^\d+_[\w-]+\.sql$/.test(f)).sort();
    const applied: string[] = [];
    for (const file of files) {
      const version = file.replace(/\.sql$/, "");
      if (done.has(version)) continue;
      const sql = await fs.readFile(path.join(DIR, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(`INSERT INTO schema_migrations (version) VALUES ($1)`, [version]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw explain(version, err);
      }
      applied.push(version);
    }
    if (applied.length) log.info(`postgres migrations applied: ${applied.join(", ")}`);
    return applied;
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${LOCK})`).catch(() => {});
    client.release();
  }
}
