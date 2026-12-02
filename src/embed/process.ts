import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../core/config.ts";
import type { EmbedReply, EmbedRequest } from "./child.ts";
import type { TextEmbedder } from "./model.ts";

const IDLE_MS = 5 * 60_000;
/** child.ts next to this file; .ts when running from source, .js when built. */
const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), `child${path.extname(fileURLToPath(import.meta.url))}`);

/** The transformers embedder in a child process, started on demand and stopped after five idle minutes. */
export class ChildEmbedder implements TextEmbedder {
  readonly model: string;
  readonly dim: number;
  private child: ChildProcess | null = null;
  private next = 1;
  private waiting = new Map<number, { resolve: (v: number[][]) => void; reject: (e: Error) => void }>();
  private idle: NodeJS.Timeout | undefined;

  constructor(private readonly cfg: Config) {
    this.model = cfg.embedding.model;
    this.dim = cfg.embedding.dim;
  }

  documents(texts: string[]): Promise<number[][]> {
    return this.call("documents", texts);
  }

  async query(text: string): Promise<number[]> {
    return (await this.call("query", [text]))[0] ?? [];
  }

  private call(kind: EmbedRequest["kind"], texts: string[]): Promise<number[][]> {
    if (this.idle) clearTimeout(this.idle);
    const child = this.spawn();
    const id = this.next++;
    return new Promise<number[][]>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      // While a reply is due the channel keeps the process alive; when idle it must not.
      child.ref();
      child.channel?.ref();
      child.send({ id, kind, texts } satisfies EmbedRequest);
    });
  }

  private spawn(): ChildProcess {
    if (this.child) return this.child;
    const child = fork(CHILD, [], {
      env: { ...process.env, MEMORCY_EMBED_CFG: JSON.stringify({ embedding: this.cfg.embedding, dataDir: this.cfg.dataDir }) },
      serialization: "advanced",
    });
    child.on("message", (m: EmbedReply) => {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if ("error" in m) w.reject(new Error(m.error));
      else w.resolve(m.vecs);
      if (this.waiting.size === 0) this.rest(child);
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      for (const w of this.waiting.values()) w.reject(new Error(`embedder process exited (${signal ?? code})`));
      this.waiting.clear();
    });
    this.child = child;
    return child;
  }

  private rest(child: ChildProcess): void {
    child.unref();
    child.channel?.unref();
    this.idle = setTimeout(() => {
      if (this.child === child && this.waiting.size === 0) child.kill();
    }, IDLE_MS);
    this.idle.unref?.();
  }
}
