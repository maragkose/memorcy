/**
 * Parse the MCP `graph_query` arguments into validated pieces so no caller text
 * reaches a query. Path grammar, one to three hops:
 *   ((<-|->) edge (<-|->) table)+      e.g. `<-touched<-session`, `->decided->decision`
 * `?` stands for any table.
 */
import type { NodeRef } from "./types.ts";

export const NODE_TABLES = [
  "project", "repo", "file", "document", "command", "prompt", "decision", "backlog_item",
  "commit", "pattern", "pattern_pref", "profile", "person", "tool_call", "session",
] as const;

export const EDGE_TABLES = ["about", "contains", "touched", "decided", "changed", "mentions", "links", "evidence", "ran"] as const;

export const MAX_HOPS = 3;

export interface Hop {
  /** `out` follows `->edge->`, `in` follows `<-edge<-`. */
  dir: "out" | "in";
  edge: string;
  /** Target table, or `?` for any. */
  table: string;
}

const HOP = /^(<-|->)([a-z_]+)(<-|->)([a-z_]+|\?)/;

export function parsePath(path: string): Hop[] {
  let rest = path.replace(/\s+/g, "");
  const hops: Hop[] = [];
  while (rest) {
    const m = HOP.exec(rest);
    if (!m) throw new Error(`invalid edge path near '${rest.slice(0, 40)}'`);
    const [whole, a, edge, b, table] = m as unknown as [string, string, string, string, string];
    if (a !== b) throw new Error(`mixed arrow directions in '${whole}'`);
    if (!(EDGE_TABLES as readonly string[]).includes(edge)) throw new Error(`unknown edge '${edge}'`);
    if (table !== "?" && !(NODE_TABLES as readonly string[]).includes(table)) throw new Error(`unknown table '${table}'`);
    hops.push({ dir: a === "->" ? "out" : "in", edge, table });
    rest = rest.slice(whole.length);
  }
  if (hops.length === 0) throw new Error("edge path is empty");
  if (hops.length > MAX_HOPS) throw new Error(`edge path has more than ${MAX_HOPS} hops`);
  return hops;
}

/** `session:cursor::abc`, ``session:`cursor::abc` ``, or `session:⟨…⟩` → {table, id}. */
export function parseNodeId(raw: string): NodeRef {
  const i = raw.indexOf(":");
  if (i <= 0) throw new Error(`node id must look like table:key, got '${raw}'`);
  const table = raw.slice(0, i);
  if (!(NODE_TABLES as readonly string[]).includes(table)) throw new Error(`unknown table '${table}'`);
  const id = raw.slice(i + 1).replace(/^[`⟨]/, "").replace(/[`⟩]$/, "");
  if (!id) throw new Error(`node id '${raw}' has no key`);
  return { table, id };
}
