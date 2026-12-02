/**
 * BM25 via pg_textsearch. Queries ORDER BY the `<@>` expression without selecting
 * it: the index score is only reused for an unselected sort key, and selecting it
 * re-tokenizes every row (265 ms against 1.2 ms in the spike). Rank comes from
 * row order, so `score` is minus the position.
 */
import type { RankedRow, SearchStore, SearchTable, TextSearchOpts, VectorTable } from "../types.ts";
import { rows, tx, vectorLiteral, type Db, type EmbedSpec } from "./db.ts";

const RRF_K = 60;

const bm25 = (col: string, index: string) => `fts_prep(${col}) <@> to_bm25query(fts_prep($1), '${index}')`;

/**
 * Only the BM25 index scan leaves out rows that do not match. Another index (a selective
 * project filter) or a seq scan (a small table) sorts every row, so {@link indexOnly}
 * rules those plans out. A `score < 0` predicate would also keep non-matches out, but it
 * re-tokenizes every row it checks: 386 ms against 2 ms for 100 documents.
 */
const ranked = (col: string, index: string) => `ORDER BY ${bm25(col, index)}`;

async function indexOnly<T>(db: Db, sql: string, params: unknown[]): Promise<T[]> {
  return tx(db, async (c) => {
    await c.query("SET LOCAL enable_seqscan = off");
    await c.query("SET LOCAL enable_sort = off");
    return rows<T>(c, sql, params);
  });
}

const SINGLE: Record<Exclude<SearchTable, "document" | "tool_call">, { sql: string; tags: boolean }> = {
  session: {
    tags: true,
    sql: `SELECT id, 'session' AS type, coalesce(summary, title, external_id) AS title, started_at AS ts, project, pinned
          FROM session
          WHERE ($2::text IS NULL OR project = $2) AND ($3::text IS NULL OR $3 = ANY(tags))
          ${ranked("summary", "session_bm25")}
          LIMIT $4`,
  },
  prompt: {
    tags: false,
    sql: `SELECT id, 'prompt' AS type, text AS title, ts, project
          FROM prompt
          WHERE ($2::text IS NULL OR project = $2)
          ${ranked("text", "prompt_bm25")}
          LIMIT $3`,
  },
  decision: {
    tags: false,
    sql: `SELECT id, 'decision' AS type, text AS title, project
          FROM decision
          WHERE ($2::text IS NULL OR project = $2)
          ${ranked("text", "decision_bm25")}
          LIMIT $3`,
  },
  commit: {
    tags: false,
    sql: `SELECT id, 'commit' AS type, message AS title, committed_at AS ts, project
          FROM commit
          WHERE ($2::text IS NULL OR project = $2)
          ${ranked("message", "commit_bm25")}
          LIMIT $3`,
  },
};

// The tool kind and argument summary title the hit; the result text is searched too.
const TOOL_CALL_SQL = `
  SELECT id, 'tool_call' AS type, tool || coalesce(': ' || nullif(args_text, ''), '') AS title, ts, project
  FROM tool_call
  WHERE ($2::text IS NULL OR project = $2) AND ($3::text IS NULL OR tool = $3)
  ${ranked("args_text || ' ' || result", "tool_call_bm25")}
  LIMIT $4`;

// Title and content have separate indexes; their rankings fuse by Reciprocal Rank Fusion.
const DOCUMENT_SQL = `
  WITH c AS (
    SELECT id, row_number() OVER () AS r FROM (
      SELECT id FROM document
      WHERE ($2::text IS NULL OR project = $2) AND ($3::text IS NULL OR $3 = ANY(tags))
      ${ranked("content", "document_content_bm25")}
      LIMIT $5) x
  ), t AS (
    SELECT id, row_number() OVER () AS r FROM (
      SELECT id FROM document
      WHERE ($2::text IS NULL OR project = $2) AND ($3::text IS NULL OR $3 = ANY(tags))
      ${ranked("title", "document_title_bm25")}
      LIMIT $5) x
  )
  SELECT d.id, 'document' AS type, coalesce(d.title, d.path) AS title, d.source_mtime AS ts, d.project, d.pinned,
         coalesce(1.0 / (${RRF_K} + c.r), 0) + coalesce(1.0 / (${RRF_K} + t.r), 0) AS score
  FROM c FULL JOIN t USING (id)
  JOIN document d USING (id)
  ORDER BY score DESC
  LIMIT $4`;

const VECTOR: Record<VectorTable, { title: string; ts: string; pinned: string }> = {
  session: { title: "coalesce(o.summary, o.title, o.external_id)", ts: "o.started_at", pinned: "o.pinned" },
  decision: { title: "o.text", ts: "NULL::timestamptz", pinned: "false" },
  commit: { title: "o.message", ts: "o.committed_at", pinned: "false" },
  prompt: { title: "o.text", ts: "o.ts", pinned: "false" },
  document: { title: "coalesce(o.title, o.path)", ts: "o.source_mtime", pinned: "o.pinned" },
};

const SNIPPET_CHARS = 300;

export function pgSearch(db: Db, embed: EmbedSpec): SearchStore {
  return {
    async text(table: SearchTable, query: string, opts: TextSearchOpts) {
      const project = opts.project ?? null;
      if (table === "document") {
        const out = await indexOnly<RankedRow>(db, DOCUMENT_SQL, [query, project, opts.tag ?? null, opts.limit, Math.max(50, opts.limit * 5)]);
        return out.map((r) => ({ ...r, score: Number(r.score) }));
      }
      if (table === "tool_call") {
        if (opts.tag) return [];
        const out = await indexOnly<Omit<RankedRow, "score">>(db, TOOL_CALL_SQL, [query, project, opts.tool ?? null, opts.limit]);
        return out.map((r, i) => ({ ...r, score: -(i + 1) }));
      }
      const spec = SINGLE[table];
      // Prompts, decisions, and commits carry no tags.
      if (opts.tag && !spec.tags) return [];
      const params = spec.tags ? [query, project, opts.tag ?? null, opts.limit] : [query, project, opts.limit];
      const out = await indexOnly<Omit<RankedRow, "score">>(db, spec.sql, params);
      return out.map((r, i) => ({ ...r, score: -(i + 1) }));
    },

    async vector(table, vec, { limit, project }) {
      if (!embed.model) throw new Error("embeddings are not configured");
      const v = VECTOR[table];
      // The partial HNSW indexes match only on a literal model, a literal table, and the same cast.
      const model = embed.model.replace(/'/g, "''");
      const dist = `e.vec::halfvec(${embed.dim}) <=> $1::halfvec(${embed.dim})`;
      const params = [vectorLiteral(vec), limit, project ?? null];
      let out = await rows<RankedRow & { dist: number }>(
        db,
        `SELECT o.id, '${table}' AS type, ${v.title} AS title, ${v.ts} AS ts, o.project, ${v.pinned} AS pinned, ${dist} AS dist
         FROM embedding e JOIN ${table} o ON o.id = e.owner_id
         WHERE e.owner_table = '${table}' AND e.model = '${model}' AND ($3::text IS NULL OR o.project = $3)
         ORDER BY ${dist}
         LIMIT $2`,
        params,
      );
      if (table === "document") {
        const chunks = await rows<RankedRow & { dist: number }>(
          db,
          `SELECT o.id, 'document' AS type, ${v.title} AS title, ${v.ts} AS ts, o.project, o.pinned,
                  left(c.text, ${SNIPPET_CHARS}) AS snippet, ${dist} AS dist
           FROM embedding e JOIN document_chunk c ON c.id = e.owner_id JOIN document o ON o.id = c.document_id
           WHERE e.owner_table = 'document_chunk' AND e.model = '${model}' AND ($3::text IS NULL OR o.project = $3)
           ORDER BY ${dist}
           LIMIT $2`,
          params,
        );
        const best = new Map<string, RankedRow & { dist: number }>();
        for (const r of [...out, ...chunks]) {
          const cur = best.get(r.id);
          if (!cur || Number(r.dist) < Number(cur.dist)) best.set(r.id, r);
        }
        out = [...best.values()].sort((a, b) => Number(a.dist) - Number(b.dist)).slice(0, limit);
      }
      return out.map(({ dist, ...r }) => ({ ...r, score: 1 - Number(dist) }));
    },
  };
}
