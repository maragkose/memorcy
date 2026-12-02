import { parsePath } from "../graph-path.ts";
import type { GraphStore } from "../types.ts";
import { rows, type Db } from "./db.ts";

export function pgGraph(db: Db): GraphStore {
  return {
    /** Hops become chained joins over `edge_all`; names come from the validated parse and travel as parameters. */
    async traverse(from, path) {
      const hops = parsePath(path);
      const params: unknown[] = [from.table, from.id];
      const ctes = [`h0 AS (SELECT $1::text AS t, $2::text AS i)`];
      hops.forEach((h, n) => {
        params.push(h.edge, h.table);
        const [near, far] = h.dir === "out" ? ["src", "dst"] : ["dst", "src"];
        const k = params.length - 1;
        ctes.push(
          `h${n + 1} AS (
             SELECT DISTINCT e.${far}_table AS t, e.${far}_id AS i
             FROM edge_all e JOIN h${n} p ON e.${near}_table = p.t AND e.${near}_id = p.i
             WHERE e.kind = $${k} AND ($${k + 1} = '?' OR e.${far}_table = $${k + 1}))`,
        );
      });
      const out = await rows<{ t: string; i: string }>(db, `WITH ${ctes.join(", ")} SELECT t, i FROM h${hops.length}`, params);
      return [{ related: out.map((r) => `${r.t}:${r.i}`) }];
    },
  };
}
