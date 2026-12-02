import pg from "pg";
import type { EmbedTable } from "../types.ts";

// bigint columns (bytes, counts) fit in a JS number here; the driver default is a string.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export type Db = pg.Pool;

const NUL = /\u0000/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function scrub(v: unknown): unknown {
  if (typeof v === "string") {
    const s = v.includes("\u0000") ? v.replace(NUL, "") : v;
    return s.replace(LONE_SURROGATE, "\ufffd");
  }
  if (Array.isArray(v)) return v.map(scrub);
  return v;
}

/** Postgres text cannot hold NUL; ingested files and transcripts can contain it. */
export class Client extends pg.Client {
  // Forwards every pg.Client.query overload.
  override query(...args: any[]): any {
    if (Array.isArray(args[1])) args[1] = args[1].map(scrub);
    else if (args[0] && typeof args[0] === "object" && Array.isArray(args[0].values)) args[0].values = args[0].values.map(scrub);
    return (super.query as any)(...args);
  }
}

/** jsonb rejects the \u0000 escape and lone surrogate escapes, so clean strings before serializing. */
export const json = (v: unknown): string => JSON.stringify(v, (_k, x) => scrub(x));

/** Absent fields are left off rows rather than set to null; callers test for presence. */
function present<T>(row: Record<string, unknown>): T {
  for (const k of Object.keys(row)) if (row[k] === null) delete row[k];
  return row as T;
}

export async function rows<T>(db: Db | pg.PoolClient, sql: string, params: unknown[] = []): Promise<T[]> {
  const res = await db.query(sql, params);
  return res.rows.map((r) => present<T>(r));
}

export async function first<T>(db: Db | pg.PoolClient, sql: string, params: unknown[] = []): Promise<T | null> {
  return (await rows<T>(db, sql, params))[0] ?? null;
}

export async function tx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

export function iso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  return (v as string | null) ?? null;
}

/** pgvector text form. */
export const vectorLiteral = (v: number[]): string => `[${v.join(",")}]`;

export interface EmbedSpec {
  /** Model name rows are stored under, or undefined when embeddings are off. */
  model?: string;
  dim: number;
}

/**
 * The partial HNSW index for one model and owner table. One index over every table
 * returns the nearest rows of any table, and the table filter then drops them all.
 */
export function vectorIndexName(spec: EmbedSpec, table: EmbedTable): string {
  const slug = (spec.model ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 24);
  return `embedding_hnsw_${slug}_${spec.dim}_${table}`;
}

/** Link a row to its project node, if that project exists. */
export async function relateProject(db: Db | pg.PoolClient, srcTable: string, srcId: string, slug: string): Promise<void> {
  await db.query(
    `INSERT INTO about (src_table, src_id, project_id) SELECT $1, $2, id FROM project WHERE slug = $3
     ON CONFLICT DO NOTHING`,
    [srcTable, srcId, slug],
  );
}
