/**
 * One-way copy from a pre-Postgres SurrealDB into Postgres. SurrealDB is only
 * read. Every id is kept, so links, pins, tags, and backlog claims survive
 * (REQ-003). The whole copy is one transaction: it lands completely or not at all.
 */
import type pg from "pg";
import { Surreal } from "surrealdb";
import type { Config } from "../core/config.ts";
import { log } from "../core/log.ts";
import { json, tx } from "./pg/db.ts";
import { embedSpec, openPgPool } from "./pg/index.ts";

/** The SurrealDB server to read from. It must already be running. */
export interface SurrealSource {
  url: string;
  user: string;
  pass: string;
  namespace: string;
  database: string;
}

export const DEFAULT_SOURCE: SurrealSource = {
  url: "ws://127.0.0.1:8000/rpc",
  user: "root",
  pass: "root",
  namespace: "memorcy",
  database: "memory",
};

async function connectSurreal(src: SurrealSource): Promise<Surreal> {
  const db = new Surreal();
  await db.connect(src.url, { authentication: { username: src.user, password: src.pass } });
  await db.use({ namespace: src.namespace, database: src.database });
  return db;
}

interface Step {
  /** Target table. */
  table: string;
  /** SurrealQL that returns rows with the target's column names, in a stable order. */
  select: string;
  /** Target columns and their types, for jsonb_to_recordset. */
  cols: Record<string, string>;
  /** SQL over `x` (the incoming row) that must hold for the row to be copied. */
  where?: string;
  /** Rows already present are skipped instead of failing (deduplicating relations). */
  onConflict?: "nothing";
  pageSize?: number;
}

const exists = (table: string, col: string, key = "id") => `EXISTS (SELECT 1 FROM ${table} t WHERE t.${key} = x.${col})`;

/** Parents before children, so foreign keys hold as rows arrive. */
const STEPS: Step[] = [
  { table: "project", select: `SELECT record::id(id) AS id, name, slug, path FROM project ORDER BY id`, cols: { id: "text", name: "text", slug: "text", path: "text" } },
  { table: "file", select: `SELECT record::id(id) AS id, path, language FROM file ORDER BY id`, cols: { id: "text", path: "text", language: "text" } },
  { table: "command", select: `SELECT record::id(id) AS id, text FROM command ORDER BY id`, cols: { id: "text", text: "text" } },
  {
    table: "session",
    // A session caught mid-enrichment is re-queued; one caught mid-write is redone by the next sync.
    select: `SELECT record::id(id) AS id, tool, external_id, project, title, summary,
                    IF status = 'enriching' THEN 'raw' ELSE status END AS status,
                    started_at, ended_at, source_mtime, pinned ?? false AS pinned, tags
             FROM session ORDER BY id`,
    cols: {
      id: "text", tool: "text", external_id: "text", project: "text", title: "text", summary: "text", status: "text",
      started_at: "timestamptz", ended_at: "timestamptz", source_mtime: "timestamptz", pinned: "boolean", tags: "text[]",
    },
  },
  {
    table: "prompt",
    // SurrealDB keeps no insertion order; session, then time, then id is the best stable one.
    select: `SELECT record::id(out) AS id, record::id(in) AS session_id, out.role AS role, out.text AS text, out.ts AS ts
             FROM contains ORDER BY session_id, ts, id`,
    cols: { id: "text", session_id: "text", role: "text", text: "text", ts: "timestamptz" },
    where: exists("session", "session_id"),
    pageSize: 2000,
  },
  {
    table: "document",
    select: `SELECT record::id(id) AS id, path, title, content, project, ext, bytes, source_mtime, pinned ?? false AS pinned,
                    tags, headings, frontmatter, corpus ?? 'file' AS corpus
             FROM document ORDER BY id`,
    cols: {
      id: "text", path: "text", title: "text", content: "text", project: "text", ext: "text", bytes: "bigint",
      source_mtime: "timestamptz", pinned: "boolean", tags: "text[]", headings: "text[]", frontmatter: "jsonb", corpus: "text",
    },
    pageSize: 200,
  },
  {
    table: "decision",
    // Decisions with no decided edge belong to nothing and are not copied (see the plan's REQ-006 note).
    select: `SELECT record::id(out) AS id, record::tb(in) AS source_table, record::id(in) AS source_id,
                    out.text AS text, out.kind AS kind, out.confidence AS confidence
             FROM decided ORDER BY source_table, source_id, id`,
    cols: { id: "text", source_table: "text", source_id: "text", text: "text", kind: "text", confidence: "double precision" },
    where: `(x.source_table = 'session' AND ${exists("session", "source_id")}) OR (x.source_table = 'document' AND ${exists("document", "source_id")})`,
  },
  {
    table: "commit",
    select: `SELECT record::id(id) AS id, hash, message, author, branch, repo, project, committed_at FROM commit ORDER BY id`,
    cols: { id: "text", hash: "text", message: "text", author: "text", branch: "text", repo: "text", project: "text", committed_at: "timestamptz" },
  },
  {
    table: "backlog_item",
    select: `SELECT record::id(id) AS id, fingerprint, text, kind, status ?? 'open' AS status, project, topic, source_table, source_id,
                    source_present ?? true AS source_present, rel_path, doc_status, claimed_by, claimed_at, updated_by,
                    created_at ?? time::now() AS created_at, updated_at ?? time::now() AS updated_at
             FROM backlog_item ORDER BY id`,
    cols: {
      id: "text", fingerprint: "text", text: "text", kind: "text", status: "text", project: "text", topic: "text",
      source_table: "text", source_id: "text", source_present: "boolean", rel_path: "text", doc_status: "text",
      claimed_by: "text", claimed_at: "timestamptz", updated_by: "text", created_at: "timestamptz", updated_at: "timestamptz",
    },
  },
  {
    table: "pattern",
    select: `SELECT record::id(id) AS id, key, kind, label, action, symbol, score, support, scope ?? '*' AS scope,
                    muted ?? false AS muted, pinned ?? false AS pinned, first_seen, last_seen, updated_at
             FROM pattern ORDER BY id`,
    cols: {
      id: "text", key: "text", kind: "text", label: "text", action: "text", symbol: "text", score: "double precision",
      support: "integer", scope: "text", muted: "boolean", pinned: "boolean", first_seen: "timestamptz", last_seen: "timestamptz",
      updated_at: "timestamptz",
    },
  },
  {
    table: "pattern_pref",
    select: `SELECT record::id(id) AS id, key, state, action, updated_at FROM pattern_pref ORDER BY id`,
    cols: { id: "text", key: "text", state: "text", action: "text", updated_at: "timestamptz" },
  },
  {
    table: "profile",
    select: `SELECT record::id(id) AS id, data, updated_at FROM profile ORDER BY id`,
    cols: { id: "text", data: "jsonb", updated_at: "timestamptz" },
  },
  {
    table: "touched",
    select: `SELECT record::id(in) AS session_id, record::id(out) AS file_id, op FROM touched ORDER BY id`,
    cols: { session_id: "text", file_id: "text", op: "text" },
    where: `${exists("session", "session_id")} AND ${exists("file", "file_id")}`,
    pageSize: 5000,
  },
  {
    table: "ran",
    select: `SELECT record::id(in) AS session_id, record::id(out) AS command_id FROM ran ORDER BY id`,
    cols: { session_id: "text", command_id: "text" },
    where: `${exists("session", "session_id")} AND ${exists("command", "command_id")}`,
    pageSize: 5000,
  },
  {
    table: "changed",
    select: `SELECT record::id(in) AS commit_id, record::id(out) AS file_id FROM changed ORDER BY id`,
    cols: { commit_id: "text", file_id: "text" },
    where: `${exists("commit", "commit_id")} AND ${exists("file", "file_id")}`,
    onConflict: "nothing",
    pageSize: 5000,
  },
  {
    table: "about",
    select: `SELECT record::tb(in) AS src_table, record::id(in) AS src_id, record::id(out) AS project_id FROM about ORDER BY id`,
    cols: { src_table: "text", src_id: "text", project_id: "text" },
    where: exists("project", "project_id"),
    onConflict: "nothing",
    pageSize: 5000,
  },
  {
    table: "mentions",
    select: `SELECT record::id(in) AS document_id, record::id(out) AS file_id FROM mentions ORDER BY id`,
    cols: { document_id: "text", file_id: "text" },
    where: `${exists("document", "document_id")} AND ${exists("file", "file_id")}`,
    onConflict: "nothing",
  },
  {
    table: "links",
    select: `SELECT record::id(in) AS src_id, record::id(out) AS dst_id FROM links ORDER BY id`,
    cols: { src_id: "text", dst_id: "text" },
    where: `${exists("document", "src_id")} AND ${exists("document", "dst_id")}`,
    onConflict: "nothing",
  },
  {
    table: "evidence",
    select: `SELECT record::id(in) AS pattern_id, record::tb(out) AS dst_table, record::id(out) AS dst_id FROM evidence ORDER BY id`,
    cols: { pattern_id: "text", dst_table: "text", dst_id: "text" },
    where: exists("pattern", "pattern_id"),
    onConflict: "nothing",
  },
];

/** Vector fields on SurrealDB rows, copied into the embedding table under the configured model. */
const EMBEDDINGS: Array<{ table: string; field: string }> = [
  { table: "session", field: "summary_embedding" },
  { table: "document", field: "content_embedding" },
  { table: "prompt", field: "text_embedding" },
  { table: "decision", field: "text_embedding" },
];

/** Tables the copy writes, children first, for --force. */
export const TARGET_TABLES = [
  "embedding", "evidence", "links", "mentions", "about", "changed", "ran", "touched", "profile", "pattern_pref",
  "pattern", "backlog_item", "commit", "decision", "document", "prompt", "session", "command", "file", "project",
];

export interface MigrateReport {
  /** Per target table: rows read from SurrealDB and rows written. */
  tables: Record<string, { read: number; written: number }>;
  embeddings: number;
  seconds: number;
}

/**
 * A select ending in `FROM <t> ORDER BY id` pages by record id, which stays correct
 * while the daemon writes (offset paging repeated rows). Any other select is read in
 * one query, a consistent snapshot, and handed on in chunks.
 */
async function* pages(db: Surreal, select: string, size: number): AsyncGenerator<Record<string, unknown>[]> {
  const keyset = /^([\s\S]*FROM (\w+)) ORDER BY id$/.exec(select.trim());
  if (!keyset) {
    const [rows] = await db.query<[Record<string, unknown>[]]>(`${select};`);
    for (let i = 0; i < (rows ?? []).length; i += size) yield rows!.slice(i, i + size);
    return;
  }
  const [, base, table] = keyset as unknown as [string, string, string];
  let after: unknown;
  for (;;) {
    const where = after === undefined ? "" : "WHERE id > $after";
    const [rows] = await db.query<[Array<Record<string, unknown> & { _rid: unknown }>]>(
      `${base.replace(/^SELECT /, "SELECT id AS _rid, ")} ${where} ORDER BY id LIMIT ${size};`,
      { after, table },
    );
    if (!rows?.length) return;
    after = rows[rows.length - 1]!._rid;
    yield rows.map(({ _rid, ...r }) => r);
    if (rows.length < size) return;
  }
}

async function copy(c: pg.PoolClient, src: Surreal, step: Step): Promise<{ read: number; written: number }> {
  const names = Object.keys(step.cols);
  const decl = names.map((n) => `${n} ${step.cols[n]}`).join(", ");
  const sql = `INSERT INTO ${step.table} (${names.join(", ")})
               SELECT ${names.map((n) => `x.${n}`).join(", ")}
               FROM ROWS FROM (jsonb_to_recordset($1::jsonb) AS (${decl})) WITH ORDINALITY AS x(${names.join(", ")}, ord)
               ${step.where ? `WHERE ${step.where}` : ""}
               ORDER BY x.ord
               ${step.onConflict === "nothing" ? "ON CONFLICT DO NOTHING" : ""}`;
  let read = 0;
  let written = 0;
  for await (const rows of pages(src, step.select, step.pageSize ?? 1000)) {
    read += rows.length;
    written += (await c.query(sql, [json(rows)])).rowCount ?? 0;
  }
  return { read, written };
}

async function copyEmbeddings(c: pg.PoolClient, src: Surreal, model: string): Promise<number> {
  let n = 0;
  for (const { table, field } of EMBEDDINGS) {
    const select = `SELECT record::id(id) AS owner_id, ${field} AS vec FROM ${table}
                    WHERE type::is_array(${field}) AND array::len(${field}) > 0 ORDER BY id`;
    for await (const rows of pages(src, select, 500)) {
      for (const r of rows) {
        const vec = r.vec as number[];
        await c.query(
          `INSERT INTO embedding (owner_table, owner_id, model, dim, vec) VALUES ($1, $2, $3, $4, $5::halfvec)`,
          [table, r.owner_id, model, vec.length, `[${vec.join(",")}]`],
        );
        n++;
      }
    }
  }
  return n;
}

export interface CopyCheck {
  name: string;
  expected: number | string;
  actual: number | string;
  ok: boolean;
  /** A few mismatching keys, for field checks. */
  examples?: string[];
}

/** SurrealQL count per target table, using the copy's rules (REQ-006). */
const SOURCE_COUNTS: Record<string, string> = {
  project: `SELECT count() AS n FROM project GROUP ALL`,
  file: `SELECT count() AS n FROM file GROUP ALL`,
  command: `SELECT count() AS n FROM command GROUP ALL`,
  session: `SELECT count() AS n FROM session GROUP ALL`,
  prompt: `SELECT count() AS n FROM contains WHERE in.id != NONE GROUP ALL`,
  document: `SELECT count() AS n FROM document GROUP ALL`,
  decision: `SELECT count() AS n FROM decided WHERE in.id != NONE GROUP ALL`,
  commit: `SELECT count() AS n FROM commit GROUP ALL`,
  backlog_item: `SELECT count() AS n FROM backlog_item GROUP ALL`,
  pattern: `SELECT count() AS n FROM pattern GROUP ALL`,
  pattern_pref: `SELECT count() AS n FROM pattern_pref GROUP ALL`,
  profile: `SELECT count() AS n FROM profile GROUP ALL`,
  touched: `SELECT count() AS n FROM touched GROUP ALL`,
  ran: `SELECT count() AS n FROM ran GROUP ALL`,
  changed: `SELECT count() AS n FROM (SELECT in, out FROM changed GROUP BY in, out) GROUP ALL`,
  about: `SELECT count() AS n FROM (SELECT in, out FROM about GROUP BY in, out) GROUP ALL`,
  mentions: `SELECT count() AS n FROM (SELECT in, out FROM mentions GROUP BY in, out) GROUP ALL`,
  links: `SELECT count() AS n FROM (SELECT in, out FROM links GROUP BY in, out) GROUP ALL`,
  evidence: `SELECT count() AS n FROM (SELECT in, out FROM evidence GROUP BY in, out) GROUP ALL`,
};

/** Curated values keyed by id, read from both sides and compared exactly. */
const FIELD_CHECKS: Array<{ name: string; surql: string; sql: string }> = [
  {
    name: "session pins and tags",
    surql: `SELECT record::id(id) AS k, [pinned ?? false, tags ?? []] AS v FROM session`,
    sql: `SELECT id AS k, jsonb_build_array(pinned, coalesce(to_jsonb(tags), '[]')) AS v FROM session`,
  },
  {
    name: "document pins and tags",
    surql: `SELECT record::id(id) AS k, [pinned ?? false, tags ?? []] AS v FROM document`,
    sql: `SELECT id AS k, jsonb_build_array(pinned, coalesce(to_jsonb(tags), '[]')) AS v FROM document`,
  },
  {
    name: "backlog status and claims",
    surql: `SELECT fingerprint AS k, [status ?? 'open', claimed_by ?? NULL, IF claimed_at THEN <string> claimed_at ELSE NULL END] AS v FROM backlog_item`,
    sql: `SELECT fingerprint AS k, jsonb_build_array(status, claimed_by, claimed_at) AS v FROM backlog_item`,
  },
  {
    name: "pattern prefs",
    surql: `SELECT key AS k, [state, action ?? NULL] AS v FROM pattern_pref`,
    sql: `SELECT key AS k, jsonb_build_array(state, action) AS v FROM pattern_pref`,
  },
];

/** Timestamps differ in precision and zone format between the engines; compare instants. */
function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(v)) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return v ?? null;
}

/** REQ-006: counts and curated fields, SurrealDB against Postgres. */
export async function verifyCopy(source: SurrealSource, cfg: Config): Promise<CopyCheck[]> {
  const src = await connectSurreal(source);
  const pool = await openPgPool(cfg);
  try {
    const checks: CopyCheck[] = [];
    for (const [table, surql] of Object.entries(SOURCE_COUNTS)) {
      const [rows] = await src.query<[Array<{ n: number }>]>(surql);
      const expected = rows?.[0]?.n ?? 0;
      const actual = Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
      checks.push({ name: `rows: ${table}`, expected, actual, ok: expected === actual });
    }
    const [orphans] = await src.query<[Array<{ n: number }>]>(`SELECT count() AS n FROM decision WHERE count(<-decided) = 0 GROUP ALL`);
    const skipped = orphans?.[0]?.n ?? 0;
    checks.push({ name: "skipped: decisions linked to no session or document", expected: skipped, actual: skipped, ok: true });
    for (const f of FIELD_CHECKS) {
      const [rows] = await src.query<[Array<{ k: string; v: unknown }>]>(f.surql);
      const want = new Map((rows ?? []).map((r) => [String(r.k), JSON.stringify(canon(r.v))]));
      const have = new Map((await pool.query<{ k: string; v: unknown }>(f.sql)).rows.map((r) => [r.k, JSON.stringify(canon(r.v))]));
      const bad = [...new Set([...want.keys(), ...have.keys()])].filter((k) => want.get(k) !== have.get(k));
      checks.push({
        name: `fields: ${f.name}`,
        expected: `${want.size} rows`,
        actual: `${bad.length} differ`,
        ok: bad.length === 0,
        examples: bad.slice(0, 5).map((k) => `${k}: ${want.get(k) ?? "missing"} vs ${have.get(k) ?? "missing"}`),
      });
    }
    return checks;
  } finally {
    await src.close().catch(() => {});
    await pool.end().catch(() => {});
  }
}

export async function targetRowCount(pool: pg.Pool): Promise<number> {
  const counts = await Promise.all(
    ["session", "document", "commit", "backlog_item", "pattern_pref"].map(async (t) => Number((await pool.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n)),
  );
  return counts.reduce((a, b) => a + b, 0);
}

export async function migrateSurrealToPg(source: SurrealSource, cfg: Config, opts: { force?: boolean } = {}): Promise<MigrateReport> {
  const started = Date.now();
  const src = await connectSurreal(source);
  const pool = await openPgPool(cfg);
  try {
    if (!opts.force && (await targetRowCount(pool)) > 0) {
      throw new Error("the Postgres database already has data; pass --force to replace it");
    }
    // The SurrealDB stack only ever embedded through Ollama.
    const model = cfg.embed === "ollama" ? embedSpec(cfg).model : undefined;
    const report: MigrateReport = { tables: {}, embeddings: 0, seconds: 0 };
    await tx(pool, async (c) => {
      if (opts.force) await c.query(`TRUNCATE ${TARGET_TABLES.join(", ")}`);
      for (const step of STEPS) {
        const r = await copy(c, src, step);
        report.tables[step.table] = r;
        log.info(`migrate: ${step.table} ${r.written}/${r.read}`);
      }
      // Prompts and decisions carry their session's project so a project filter runs inside the BM25 scan.
      await c.query(`UPDATE prompt p SET project = s.project FROM session s WHERE s.id = p.session_id`);
      await c.query(`UPDATE decision d SET project = s.project FROM session s WHERE d.source_table = 'session' AND s.id = d.source_id`);
      if (model) report.embeddings = await copyEmbeddings(c, src, model);
    });
    await pool.query("ANALYZE");
    report.seconds = Math.round((Date.now() - started) / 100) / 10;
    return report;
  } finally {
    await src.close().catch(() => {});
    await pool.end().catch(() => {});
  }
}
