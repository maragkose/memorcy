/**
 * Text embedders. Documents and queries are embedded separately because retrieval
 * models expect a different prefix on each side.
 */
import type { Config } from "../core/config.ts";
import { OllamaProvider } from "../enrichment/llm.ts";
import { prefixes, type TextEmbedder } from "./model.ts";
import { ChildEmbedder } from "./process.ts";

export type { TextEmbedder };

class OllamaEmbedder implements TextEmbedder {
  private readonly provider: OllamaProvider;
  private readonly prefix: { query: string; doc: string };
  constructor(cfg: Config, readonly model = cfg.embedding.model, readonly dim = cfg.embedding.dim) {
    this.provider = new OllamaProvider(cfg);
    this.prefix = prefixes(model);
  }
  documents(texts: string[]) {
    return this.provider.embed(texts.map((t) => this.prefix.doc + t));
  }
  async query(text: string) {
    return (await this.provider.embed([this.prefix.query + text]))[0] ?? [];
  }
}

const cache = new Map<string, TextEmbedder>();

/** The configured embedder, shared per process, or undefined when embeddings are off. */
export function buildTextEmbedder(cfg: Config): TextEmbedder | undefined {
  if (cfg.embed !== "ollama" && cfg.embed !== "transformers") return undefined;
  const key = `${cfg.embed}:${cfg.embedding.model}`;
  let e = cache.get(key);
  if (!e) {
    e = cfg.embed === "ollama" ? new OllamaEmbedder(cfg) : new ChildEmbedder(cfg);
    cache.set(key, e);
  }
  return e;
}
