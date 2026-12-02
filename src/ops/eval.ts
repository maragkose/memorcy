/**
 * Search quality for semantic search (plan/feature-semantic-search-v1.md, REQ-004):
 * recall@10 and MRR of BM25 and hybrid search on two labelled query sets, reworded
 * queries and keyword queries.
 */
import { hybridSearch, search, type Embedder } from "../core/queries.ts";
import type { SearchHit } from "../core/types.ts";
import type { Store } from "../store/index.ts";

export interface LabelledQuery {
  query: string;
  project?: string;
  want: string[];
}

/** One `[@project ]query<TAB>id,id` per line. Blank lines and # comments are ignored. */
export function parseLabelledQueries(text: string): LabelledQuery[] {
  const out: LabelledQuery[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [raw, ids] = line.split("\t");
    if (!raw?.trim() || !ids?.trim()) throw new Error(`expected "query<TAB>ids": ${line}`);
    const m = /^@(\S+)\s+(.+)$/.exec(raw.trim());
    out.push({
      query: m ? m[2]! : raw.trim(),
      ...(m ? { project: m[1] } : {}),
      want: ids.split(",").map((s) => s.trim()).filter(Boolean),
    });
  }
  return out;
}

const TOP = 10;
/** REQ-004: hybrid MRR on reworded queries beats BM25 by this much, with recall no lower. */
export const MRR_GAIN = 0.15;

export interface Score {
  recall: number;
  mrr: number;
}

export interface SetReport {
  queries: number;
  bm25: Score;
  hybrid: Score;
  /** Queries hybrid did not answer in its top 10. */
  misses: string[];
}

export interface EvalReport {
  reworded: SetReport;
  keyword: SetReport;
  pass: boolean;
}

export async function evaluate(store: Store, reworded: LabelledQuery[], keyword: LabelledQuery[], embed: Embedder): Promise<EvalReport> {
  const owners = new Map<string, string | undefined>();
  // A prompt, decision, or tool call answers for the session it belongs to.
  const owner = async (h: SearchHit): Promise<string | undefined> => {
    const key = `${h.type}:${h.id}`;
    if (owners.has(key)) return owners.get(key);
    let id: string | undefined;
    if (h.type === "prompt") id = (await store.views.node({ table: "prompt", id: h.id }))?.session_id as string | undefined;
    else if (h.type === "decision") {
      const d = await store.views.node({ table: "decision", id: h.id });
      id = d?.source_table === "session" ? (d.source_id as string) : undefined;
    } else if (h.type === "tool_call") id = (await store.toolCalls.get(h.id))?.sessionId;
    owners.set(key, id);
    return id;
  };
  const reciprocalRank = async (hits: SearchHit[], want: Set<string>): Promise<number> => {
    for (const [i, h] of hits.slice(0, TOP).entries()) {
      if (want.has(h.id) || want.has((await owner(h)) ?? "")) return 1 / (i + 1);
    }
    return 0;
  };

  const run = async (queries: LabelledQuery[]): Promise<SetReport> => {
    const bm25: Score = { recall: 0, mrr: 0 };
    const hybrid: Score = { recall: 0, mrr: 0 };
    const misses: string[] = [];
    for (const { query, project, want } of queries) {
      const ids = new Set(want);
      const b = await reciprocalRank(await search(store, query, { project, limit: TOP }), ids);
      const h = await reciprocalRank(await hybridSearch(store, query, { project, limit: TOP }, embed), ids);
      bm25.recall += b > 0 ? 1 : 0;
      bm25.mrr += b;
      hybrid.recall += h > 0 ? 1 : 0;
      hybrid.mrr += h;
      if (!h) misses.push(query);
    }
    const n = Math.max(1, queries.length);
    for (const s of [bm25, hybrid]) {
      s.recall /= n;
      s.mrr /= n;
    }
    return { queries: queries.length, bm25, hybrid, misses };
  };

  const r = await run(reworded);
  const k = await run(keyword);
  const pass =
    r.hybrid.recall >= r.bm25.recall - 1e-9 &&
    r.hybrid.mrr - r.bm25.mrr >= MRR_GAIN - 1e-9 &&
    k.hybrid.recall >= k.bm25.recall - 1e-9;
  return { reworded: r, keyword: k, pass };
}
