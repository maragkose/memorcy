import pg from "pg";
import type { Config } from "../../core/config.ts";
import { log } from "../../core/log.ts";
import { EMBED_TABLES, type Store } from "../types.ts";
import { pgArchive } from "./archive.ts";
import { pgBacklog } from "./backlog.ts";
import { pgCommits } from "./commits.ts";
import { Client, vectorIndexName, type EmbedSpec } from "./db.ts";
import { pgDocuments } from "./documents.ts";
import { pgEmbeddings } from "./embeddings.ts";
import { pgGraph } from "./graph.ts";
import { pgJobs } from "./jobs.ts";
import { pgMaintenance } from "./maintenance.ts";
import { migrate } from "./migrate.ts";
import { pgPatterns } from "./patterns.ts";
import { pgSearch } from "./search.ts";
import { pgSessions } from "./sessions.ts";
import { pgToolCalls } from "./toolcalls.ts";
import { pgViews } from "./views.ts";

export function pgStore(pool: pg.Pool, url: string, embed: EmbedSpec = { dim: 0 }): Store {
  return {
    kind: "postgres",
    location: url.replace(/\/\/[^@/]*@/, "//"),
    sessions: pgSessions(pool),
    documents: pgDocuments(pool),
    commits: pgCommits(pool),
    search: pgSearch(pool, embed),
    views: pgViews(pool),
    patterns: pgPatterns(pool),
    backlog: pgBacklog(pool),
    maintenance: pgMaintenance(pool, url),
    graph: pgGraph(pool),
    jobs: pgJobs(url),
    archive: pgArchive(pool),
    toolCalls: pgToolCalls(pool),
    embeddings: pgEmbeddings(pool, embed),
    close: () => pool.end(),
  };
}

/** One HNSW index per model and owner table, partial on both, at the model's dimension. */
async function ensureVectorIndex(pool: pg.Pool, embed: EmbedSpec): Promise<void> {
  if (!embed.model) return;
  const model = embed.model.replace(/'/g, "''");
  for (const table of EMBED_TABLES) {
    await pool.query(
      `CREATE INDEX IF NOT EXISTS ${vectorIndexName(embed, table)} ON embedding
       USING hnsw ((vec::halfvec(${embed.dim})) halfvec_cosine_ops) WHERE model = '${model}' AND owner_table = '${table}'`,
    );
  }
}

export const embedSpec = (cfg: Config): EmbedSpec =>
  cfg.embed === "ollama" || cfg.embed === "transformers" ? { model: cfg.embedding.model, dim: cfg.embedding.dim } : { dim: 0 };

/** A pool on a migrated schema, with the configured vector index in place. */
export async function openPgPool(cfg: Config): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString: cfg.pg.url, max: 5, Client });
  // An idle client dying (server restart) must not crash the process; the next query reconnects.
  pool.on("error", (err) => log.warn("postgres idle client error", err));
  try {
    await migrate(pool);
    await ensureVectorIndex(pool, embedSpec(cfg));
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
  return pool;
}

export async function openPgStore(cfg: Config): Promise<Store> {
  const url = cfg.pg.url;
  const pool = await openPgPool(cfg);
  const store = pgStore(pool, url, embedSpec(cfg));
  log.info(`connected to Postgres at ${store.location}`);
  return store;
}
