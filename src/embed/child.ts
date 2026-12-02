/**
 * Child process that holds the local model. Inference leaves the C heap
 * fragmented, so it runs here and the parent stops the process when idle,
 * which returns all of it to the system.
 */
import type { Config } from "../core/config.ts";
import { TransformersEmbedder } from "./transformers.ts";

export interface EmbedRequest {
  id: number;
  kind: "documents" | "query";
  texts: string[];
}
export type EmbedReply = { id: number; vecs: number[][] } | { id: number; error: string };

const cfg = JSON.parse(process.env.MEMORCY_EMBED_CFG ?? "{}") as Pick<Config, "embedding" | "dataDir">;
const embedder = new TransformersEmbedder(cfg as Config);

process.on("message", async (m: EmbedRequest) => {
  let reply: EmbedReply;
  try {
    const vecs = m.kind === "query" ? [await embedder.query(m.texts[0] ?? "")] : await embedder.documents(m.texts);
    reply = { id: m.id, vecs };
  } catch (e) {
    reply = { id: m.id, error: (e as Error).message ?? String(e) };
  }
  process.send?.(reply);
});
process.on("disconnect", () => process.exit(0));
