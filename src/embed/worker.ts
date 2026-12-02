/**
 * The embedding job: works through rows that lack a vector for the configured
 * model, table by table, in time-boxed runs so the daemon's other jobs keep their
 * turn. Ingest never waits on it.
 */
import { EMBED_TABLES, type EmbedJob, type EmbedTable, type Store } from "../store/index.ts";
import type { TextEmbedder } from "./model.ts";

export interface EmbedRunOpts {
  tables?: EmbedTable[];
  /** Stop after this many computed vectors. */
  limit?: number;
  /** Stop starting new batches after this long. */
  budgetMs?: number;
  batch?: number;
  /** Checked between batches. */
  signal?: AbortSignal;
  onBatch?: (p: { table: EmbedTable; embedded: number; reused: number }) => void;
}

export interface EmbedRunResult {
  embedded: number;
  reused: number;
  /** The run stopped on its limit or budget with work left. */
  more: boolean;
  pruned?: { orphans: number; otherModels: number };
}

/** Rows fetched per queue query; finding them scans the whole table. */
const PAGE = 256;

export async function embedPending(store: Store, embedder: TextEmbedder, opts: EmbedRunOpts = {}): Promise<EmbedRunResult> {
  // On one CPU thread a batch only adds padding: 1 text at a time ran 17/s in 264 MB, 8 at a time 4.5/s in 930 MB.
  const batch = opts.batch ?? 1;
  const limit = opts.limit ?? Infinity;
  const deadline = Date.now() + (opts.budgetMs ?? Infinity);
  const out: EmbedRunResult = { embedded: 0, reused: 0, more: false };
  const stop = () => out.embedded >= limit || Date.now() >= deadline || !!opts.signal?.aborted;

  for (const table of opts.tables ?? EMBED_TABLES) {
    for (;;) {
      if (stop()) return { ...out, more: true };
      const reused = await store.embeddings.reuse(table);
      out.reused += reused;
      const jobs = await store.embeddings.pending(table, Math.max(PAGE, batch));
      if (jobs.length === 0) {
        if (reused) opts.onBatch?.({ table, embedded: 0, reused });
        break;
      }
      // Identical texts in one page are embedded once.
      const byHash = new Map<string, EmbedJob[]>();
      for (const j of jobs) byHash.set(j.hash, [...(byHash.get(j.hash) ?? []), j]);
      // Similar lengths in one batch waste less padding.
      const unique = [...byHash.values()].map((g) => g[0]!).sort((a, b) => a.text.length - b.text.length);
      for (let i = 0; i < unique.length && !stop(); i += batch) {
        const part = unique.slice(i, i + batch);
        const vecs = await embedder.documents(part.map((j) => j.text));
        const rows = part.flatMap((j, k) => byHash.get(j.hash)!.map((x) => ({ id: x.id, hash: x.hash, vec: vecs[k]! })));
        await store.embeddings.put(table, rows);
        out.embedded += part.length;
        opts.onBatch?.({ table, embedded: part.length, reused: i === 0 ? reused : 0 });
      }
    }
  }
  if (!opts.tables) out.pruned = await store.embeddings.prune();
  return out;
}
