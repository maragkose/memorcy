/**
 * Embedder on transformers.js with the ONNX runtime, CPU only, run inside the
 * child process of `process.ts`. A package ships the model in `share/models`.
 * Otherwise it is fetched from the Hugging Face hub on first use into `<dataDir>/models`.
 */
import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import type { Config } from "../core/config.ts";
import { log } from "../core/log.ts";
import { pooling, prefixes, type TextEmbedder } from "./model.ts";

type Extractor = (texts: string[], opts: { pooling: "cls" | "mean"; normalize: boolean }) => Promise<{ tolist(): number[][] }>;
type Pipeline = Extractor & { dispose(): Promise<void> };

const IDLE_MS = 5 * 60_000;
const BUNDLED_MODELS = fileURLToPath(new URL("../../share/models/", import.meta.url));

let systemCa = false;
/** Corporate proxies re-sign TLS with a root that is in the system store but not in Node's bundle. */
function trustSystemCa(): void {
  if (systemCa) return;
  systemCa = true;
  try {
    tls.setDefaultCACertificates([...tls.getCACertificates("bundled"), ...tls.getCACertificates("system")]);
  } catch (e) {
    log.debug("embed: system CA certificates not loaded", e);
  }
}

/** Download `model` (q8) into `dir` in the hub cache layout, for a package's `share/models`. */
export async function fetchModel(model: string, dir: string): Promise<void> {
  const lib = await import("@huggingface/transformers");
  trustSystemCa();
  lib.env.cacheDir = dir;
  lib.env.allowLocalModels = false;
  const pipe = await lib.pipeline("feature-extraction", model, { dtype: "q8" });
  await pipe.dispose();
}

export class TransformersEmbedder implements TextEmbedder {
  readonly model: string;
  readonly dim: number;
  private readonly prefix: { query: string; doc: string };
  private pipe: Promise<Pipeline> | null = null;
  private idle: NodeJS.Timeout | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly cfg: Config) {
    this.model = cfg.embedding.model;
    this.dim = cfg.embedding.dim;
    this.prefix = prefixes(this.model);
  }

  documents(texts: string[]): Promise<number[][]> {
    return this.run(texts.map((t) => this.prefix.doc + t));
  }

  async query(text: string): Promise<number[]> {
    return (await this.run([this.prefix.query + text]))[0] ?? [];
  }

  /** One inference at a time: parallel batches multiply peak memory without adding throughput. */
  private run(texts: string[]): Promise<number[][]> {
    const next = this.queue.then(async () => {
      if (this.idle) clearTimeout(this.idle);
      try {
        const pipe = await this.load();
        const out = await pipe(texts, { pooling: pooling(this.model), normalize: true });
        return out.tolist();
      } finally {
        this.idle = setTimeout(() => {
          this.queue = this.queue.then(() => this.unload());
        }, IDLE_MS);
        this.idle.unref?.();
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  private load(): Promise<Pipeline> {
    this.pipe ??= (async () => {
      let lib: typeof import("@huggingface/transformers");
      try {
        lib = await import("@huggingface/transformers");
      } catch {
        throw new Error("MEM_EMBED=transformers needs the optional @huggingface/transformers package (npm install)");
      }
      trustSystemCa();
      lib.env.cacheDir = path.join(this.cfg.dataDir, "models");
      if (fs.existsSync(BUNDLED_MODELS)) lib.env.localModelPath = BUNDLED_MODELS;
      const t = performance.now();
      const pipe = await lib.pipeline("feature-extraction", this.model, {
        dtype: "q8",
        // The memory arena keeps its high-water mark: about 650 MB against 220 MB without it, at the same speed.
        session_options: { intraOpNumThreads: Math.max(1, this.cfg.embedding.threads), interOpNumThreads: 1, enableCpuMemArena: false },
      });
      log.info(`embed: loaded ${this.model} in ${((performance.now() - t) / 1000).toFixed(1)}s`);
      return pipe as unknown as Pipeline;
    })().catch((e) => {
      this.pipe = null;
      throw e;
    });
    return this.pipe;
  }

  private async unload(): Promise<void> {
    const pipe = this.pipe;
    this.pipe = null;
    await (await pipe?.catch(() => null))?.dispose().catch(() => {});
  }
}
