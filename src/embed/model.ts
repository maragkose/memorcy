export interface TextEmbedder {
  /** Name vectors are stored under. */
  readonly model: string;
  readonly dim: number;
  documents(texts: string[]): Promise<number[][]>;
  query(text: string): Promise<number[]>;
}

/** Retrieval prefixes per model family; models without one embed both sides as is. */
export function prefixes(model: string): { query: string; doc: string } {
  if (/bge-.*-en/i.test(model)) return { query: "Represent this sentence for searching relevant passages: ", doc: "" };
  if (/nomic-embed-text/i.test(model)) return { query: "search_query: ", doc: "search_document: " };
  return { query: "", doc: "" };
}

/** BGE models are trained on the CLS token; most others on the mean of all tokens. */
export const pooling = (model: string): "cls" | "mean" => (/bge-/i.test(model) ? "cls" : "mean");
