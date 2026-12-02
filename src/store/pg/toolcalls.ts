import type { ToolCallRow, ToolCallStore } from "../types.ts";
import { first, iso, json, rows, tx, type Db } from "./db.ts";

const COLUMNS = `id, session_id, project, seq, ts, tool, name, args, args_text, result, result_bytes, is_error, ref`;

function toRow(r: Record<string, unknown>): ToolCallRow {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    callId: (r.id as string).slice((r.session_id as string).length + 2),
    seq: r.seq as number,
    ...(r.ts ? { ts: iso(r.ts)! } : {}),
    tool: r.tool as string,
    name: r.name as string,
    ...(r.args !== undefined ? { args: r.args } : {}),
    argsText: r.args_text as string,
    result: r.result as string,
    resultBytes: r.result_bytes as number,
    isError: r.is_error as boolean,
    ...(r.ref ? { ref: r.ref as Record<string, string | number> } : {}),
  };
}

export function pgToolCalls(db: Db): ToolCallStore {
  return {
    async replace(key, calls) {
      // Unchanged rows are left alone: the BM25 index keeps every deleted or
      // updated row until it is rebuilt, and the daemon re-ingests an active
      // session every minute. The first of two calls with one id wins.
      const unique = [...new Map(calls.map((t) => [t.callId, t] as const).reverse()).values()].reverse();
      await tx(db, async (c) => {
        await c.query(`DELETE FROM tool_call WHERE session_id = $1 AND NOT (id = ANY($2::text[]))`, [key, unique.map((t) => `${key}::${t.callId}`)]);
        // Batches keep one statement's JSON parameter well under memory limits.
        for (let i = 0; i < unique.length; i += 500) {
          const batch = unique.slice(i, i + 500).map((t) => ({
            id: `${key}::${t.callId}`,
            seq: t.seq,
            ts: t.ts ?? null,
            tool: t.tool,
            name: t.name,
            args: t.args ?? null,
            args_text: t.argsText,
            result: t.result,
            result_bytes: t.resultBytes,
            is_error: t.isError,
            ref: t.ref ?? null,
          }));
          await c.query(
            `INSERT INTO tool_call (${COLUMNS})
             SELECT x.id, $2, (SELECT project FROM session WHERE id = $2), x.seq, x.ts, x.tool, x.name, x.args, x.args_text, x.result, x.result_bytes, x.is_error, x.ref
             FROM jsonb_to_recordset($1::jsonb) AS x(id text, seq int, ts timestamptz, tool text, name text, args jsonb,
                  args_text text, result text, result_bytes int, is_error boolean, ref jsonb)
             ON CONFLICT (id) DO UPDATE SET
               session_id = EXCLUDED.session_id, project = EXCLUDED.project, seq = EXCLUDED.seq, ts = EXCLUDED.ts, tool = EXCLUDED.tool,
               name = EXCLUDED.name, args = EXCLUDED.args, args_text = EXCLUDED.args_text, result = EXCLUDED.result,
               result_bytes = EXCLUDED.result_bytes, is_error = EXCLUDED.is_error, ref = EXCLUDED.ref
             WHERE (tool_call.session_id, tool_call.project, tool_call.seq, tool_call.ts, tool_call.tool, tool_call.name, tool_call.args,
                    tool_call.args_text, tool_call.result, tool_call.result_bytes, tool_call.is_error, tool_call.ref)
               IS DISTINCT FROM (EXCLUDED.session_id, EXCLUDED.project, EXCLUDED.seq, EXCLUDED.ts, EXCLUDED.tool, EXCLUDED.name, EXCLUDED.args,
                    EXCLUDED.args_text, EXCLUDED.result, EXCLUDED.result_bytes, EXCLUDED.is_error, EXCLUDED.ref)`,
            [json(batch), key],
          );
        }
      });
    },

    async list(key, opts = {}) {
      const list = await rows<Record<string, unknown>>(
        db,
        `SELECT ${COLUMNS} FROM tool_call WHERE session_id = $1 ORDER BY seq LIMIT $2 OFFSET $3`,
        [key, opts.limit ?? 1000, opts.offset ?? 0],
      );
      return list.map(toRow);
    },

    async get(id) {
      const r = await first<Record<string, unknown>>(db, `SELECT ${COLUMNS} FROM tool_call WHERE id = $1`, [id]);
      return r ? toRow(r) : null;
    },

    async count(key) {
      const r = await first<{ n: number }>(
        db,
        key ? `SELECT count(*)::int AS n FROM tool_call WHERE session_id = $1` : `SELECT count(*)::int AS n FROM tool_call`,
        key ? [key] : [],
      );
      return r?.n ?? 0;
    },
  };
}
