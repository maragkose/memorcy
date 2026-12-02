import { EMBED_TABLES, type EmbedJob, type EmbedTable, type EmbeddingStore } from "../types.ts";
import { rows, vectorIndexName, vectorLiteral, type Db, type EmbedSpec } from "./db.ts";

/** About 512 tokens, the most the default model reads. */
const MAX_CHARS = 2000;

/**
 * The text each row is embedded from. A deterministic session summary ends in a
 * `Commands:` line, which drowns the goal in shell syntax, so it is left out.
 */
const SOURCE: Record<EmbedTable, string> = {
  session: `SELECT id, concat_ws('. ', title, regexp_replace(summary, '\\nCommands: .*$', '')) AS text FROM session WHERE status = 'ready'`,
  decision: `SELECT id, text FROM decision`,
  commit: `SELECT id, message AS text FROM commit`,
  prompt: `SELECT id, left(text, ${MAX_CHARS}) AS text FROM prompt`,
  document: `SELECT id, concat_ws(E'\\n', title, left(content, ${MAX_CHARS})) AS text FROM document WHERE corpus = 'file'`,
  document_chunk: `SELECT id, concat_ws(E'\\n', heading, text) AS text FROM document_chunk`,
};

/** Rows of `$1` with text but no vector of model `$2` for that exact text. */
const need = (t: EmbedTable) => `
  WITH src AS (
    SELECT id, left(btrim(text), ${MAX_CHARS}) AS text FROM (${SOURCE[t]}) s WHERE btrim(coalesce(text, '')) <> ''
  ), need AS (
    SELECT s.id, s.text, md5(s.text) AS hash FROM src s
    WHERE NOT EXISTS (SELECT 1 FROM embedding e
                      WHERE e.owner_table = $1 AND e.owner_id = s.id AND e.model = $2 AND e.text_hash = md5(s.text))
  )`;

const UPSERT = `ON CONFLICT (owner_table, owner_id, model)
  DO UPDATE SET dim = EXCLUDED.dim, vec = EXCLUDED.vec, text_hash = EXCLUDED.text_hash`;

export function pgEmbeddings(db: Db, embed: EmbedSpec): EmbeddingStore {
  const model = embed.model;
  return {
    model,

    async reuse(table) {
      if (!model) return 0;
      const res = await db.query(
        `${need(table)}
         INSERT INTO embedding (owner_table, owner_id, model, dim, vec, text_hash)
         SELECT DISTINCT ON (n.id) $1, n.id, $2, x.dim, x.vec, n.hash
         FROM need n JOIN embedding x ON x.model = $2 AND x.text_hash = n.hash
         ${UPSERT}`,
        [table, model],
      );
      return res.rowCount ?? 0;
    },

    async pending(table, limit) {
      if (!model) return [];
      return rows<EmbedJob>(db, `${need(table)} SELECT id, text, hash FROM need LIMIT $3`, [table, model, limit]);
    },

    async put(table, batch) {
      if (!model || batch.length === 0) return;
      await db.query(
        `INSERT INTO embedding (owner_table, owner_id, model, dim, vec, text_hash)
         SELECT $1, id, $2, $3, v::halfvec, h FROM unnest($4::text[], $5::text[], $6::text[]) AS x(id, h, v)
         ${UPSERT}`,
        [table, model, batch[0]!.vec.length, batch.map((r) => r.id), batch.map((r) => r.hash), batch.map((r) => vectorLiteral(r.vec))],
      );
    },

    async coverage() {
      if (!model) return [];
      const out = [];
      for (const table of EMBED_TABLES) {
        const [r] = await rows<{ rows: number; embedded: number }>(
          db,
          `${need(table)}
           SELECT (SELECT count(*) FROM src)::int AS rows, (SELECT count(*) FROM src)::int - (SELECT count(*) FROM need)::int AS embedded`,
          [table, model],
        );
        out.push({ table, rows: r?.rows ?? 0, embedded: r?.embedded ?? 0 });
      }
      return out;
    },

    async prune() {
      if (!model) return { orphans: 0, otherModels: 0 };
      let orphans = 0;
      for (const table of EMBED_TABLES) {
        const res = await db.query(
          `DELETE FROM embedding e WHERE e.owner_table = $1 AND NOT EXISTS (SELECT 1 FROM ${table} o WHERE o.id = e.owner_id)`,
          [table],
        );
        orphans += res.rowCount ?? 0;
      }
      let otherModels = 0;
      const complete = (await this.coverage()).every((c) => c.embedded === c.rows);
      if (complete) {
        otherModels = (await db.query(`DELETE FROM embedding WHERE model <> $1`, [model])).rowCount ?? 0;
        const keep = EMBED_TABLES.map((t) => vectorIndexName(embed, t));
        for (const { indexname } of await rows<{ indexname: string }>(
          db,
          `SELECT indexname FROM pg_indexes
           WHERE schemaname = current_schema() AND tablename = 'embedding' AND indexname LIKE 'embedding_hnsw_%' AND indexname <> ALL($1)`,
          [keep],
        )) {
          await db.query(`DROP INDEX IF EXISTS "${indexname}"`);
        }
      }
      return { orphans, otherModels };
    },
  };
}
