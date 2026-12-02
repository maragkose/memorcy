/**
 * Cursor agent chat databases: `~/.cursor/chats/<hash>/<uuid>/store.db`.
 *
 * `blobs(id, data)` is content-addressed. JSON blobs are messages (`role` user,
 * assistant, tool, system) whose parts include `tool-call` and `tool-result`.
 * Protobuf blobs are tree nodes: field 1 repeats the 32-byte ids of the
 * messages in context at one step, field 26 is that step's time in ms, field 9
 * the workspace URI. The latest node holds only the context after summaries;
 * merging every node recovers the whole history in order.
 */
import type { DatabaseSync } from "node:sqlite";
import { readFields } from "./protobuf.ts";

export interface ChatMeta {
  agentId?: string;
  name?: string;
  createdAt?: number;
  latestRootBlobId?: string;
}

export interface ChatMessage {
  id: string;
  role: string;
  content: unknown;
  /** Time of the first tree node that held the message, in ms. */
  ts?: number;
  /** Cursor marked the tool result as an error. */
  failed?: true;
}

export interface ChatToolCall {
  callId: string;
  name: string;
  args: unknown;
  result?: unknown;
  isError: boolean;
  ts?: number;
  /** Blob id of the tool message carrying the result, else of the assistant message making the call. */
  blob: string;
}

export interface ChatHistory {
  meta: ChatMeta;
  workspace?: string;
  messages: ChatMessage[];
  toolCalls: ChatToolCall[];
}

interface Node {
  ids: string[];
  ts?: number;
  workspace?: string;
}

interface Part {
  type?: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
}

export function readChatHistory(db: DatabaseSync): ChatHistory {
  const meta = readMeta(db);
  const messages = new Map<string, ChatMessage>();
  const nodes: Node[] = [];
  for (const row of db.prepare("SELECT id, data FROM blobs").iterate() as Iterable<{ id: string; data: Uint8Array }>) {
    const buf = Buffer.from(row.data);
    const msg = asMessage(buf);
    if (msg) {
      messages.set(row.id, { id: row.id, ...msg });
      continue;
    }
    const node = asNode(buf);
    if (node) nodes.push(node);
  }

  const order = mergeOrder(nodes, messages);
  const ordered = order.map(({ id, ts }) => ({ ...messages.get(id)!, ...(ts !== undefined ? { ts } : {}) }));
  const latest = nodes.filter((n) => n.workspace).sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))[0];
  return { meta, workspace: latest?.workspace, messages: ordered, toolCalls: pairToolCalls(ordered) };
}

function readMeta(db: DatabaseSync): ChatMeta {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = '0'").get() as { value: string | Uint8Array } | undefined;
    if (!row) return {};
    const raw = typeof row.value === "string" ? row.value : Buffer.from(row.value).toString("utf8");
    const text = /^[0-9a-f]+$/i.test(raw) ? Buffer.from(raw, "hex").toString("utf8") : raw;
    const j = JSON.parse(text) as Record<string, unknown>;
    return {
      agentId: typeof j.agentId === "string" ? j.agentId : undefined,
      name: typeof j.name === "string" ? j.name : undefined,
      createdAt: typeof j.createdAt === "number" ? j.createdAt : undefined,
      latestRootBlobId: typeof j.latestRootBlobId === "string" ? j.latestRootBlobId : undefined,
    };
  } catch {
    return {};
  }
}

function asMessage(buf: Buffer): { role: string; content: unknown; failed?: true } | null {
  if (buf[0] !== 0x7b) return null; // "{"
  try {
    const j = JSON.parse(buf.toString("utf8")) as {
      role?: unknown;
      content?: unknown;
      providerOptions?: { cursor?: { highLevelToolCallResult?: { isError?: unknown } } };
    };
    if (typeof j.role !== "string") return null;
    const failed = j.providerOptions?.cursor?.highLevelToolCallResult?.isError === true;
    return { role: j.role, content: j.content, ...(failed ? { failed: true as const } : {}) };
  } catch {
    return null;
  }
}

function asNode(buf: Buffer): Node | null {
  if (buf[0] !== 0x0a) return null; // field 1, length-delimited
  try {
    const ids: string[] = [];
    let ts: number | undefined;
    let workspace: string | undefined;
    for (const f of readFields(buf)) {
      if (f.no === 1 && f.wire === 2 && f.value.length === 32) ids.push(f.value.toString("hex"));
      else if (f.no === 26 && f.wire === 0) ts = f.value;
      else if (f.no === 9 && f.wire === 2) workspace = f.value.toString("utf8");
    }
    return ids.length ? { ids, ts, workspace } : null;
  } catch {
    return null;
  }
}

/**
 * One ordered list from many overlapping context lists. Nodes are visited by
 * time; a message not yet placed goes right before the next already-placed
 * message of its list, or at the end. A message keeps the time of the first
 * node that held it.
 */
export function mergeOrder(nodes: Node[], messages: Map<string, unknown>): Array<{ id: string; ts?: number }> {
  const sorted = nodes.map((n, i) => ({ n, i })).sort((a, b) => (a.n.ts ?? Infinity) - (b.n.ts ?? Infinity) || a.i - b.i);
  const out: string[] = [];
  const placed = new Set<string>();
  const ts = new Map<string, number>();
  for (const { n } of sorted) {
    let pending: string[] = [];
    for (const id of n.ids) {
      if (!messages.has(id)) continue;
      if (placed.has(id)) {
        if (pending.length) {
          out.splice(out.indexOf(id), 0, ...pending);
          pending = [];
        }
        continue;
      }
      placed.add(id);
      if (n.ts !== undefined) ts.set(id, n.ts);
      pending.push(id);
    }
    out.push(...pending);
  }
  for (const id of messages.keys()) if (!placed.has(id)) out.push(id); // in no node: keep, at the end
  return out.map((id) => (ts.has(id) ? { id, ts: ts.get(id)! } : { id }));
}

function parts(content: unknown): Part[] {
  return Array.isArray(content) ? (content.filter((p) => p && typeof p === "object") as Part[]) : [];
}

function pairToolCalls(messages: ChatMessage[]): ChatToolCall[] {
  const calls = new Map<string, ChatToolCall>();
  for (const m of messages) {
    for (const p of parts(m.content)) {
      if (p.type === "tool-call" && p.toolCallId && !calls.has(p.toolCallId)) {
        calls.set(p.toolCallId, { callId: p.toolCallId, name: p.toolName ?? "unknown", args: p.args, isError: false, ts: m.ts, blob: m.id });
      } else if (p.type === "tool-result" && p.toolCallId) {
        const c = calls.get(p.toolCallId) ?? { callId: p.toolCallId, name: p.toolName ?? "unknown", args: undefined, isError: false, ts: m.ts, blob: m.id };
        c.result = p.result;
        c.isError = p.isError === true || m.failed === true;
        c.blob = m.id;
        calls.set(p.toolCallId, c);
      }
    }
  }
  return [...calls.values()];
}

/** Text of a message as a person reads it, or "" when it is injected context or a summary. */
export function messageText(m: ChatMessage): string {
  if (m.role === "assistant") {
    return parts(m.content)
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text!)
      .join("\n")
      .trim();
  }
  if (m.role !== "user") return "";
  const text = (typeof m.content === "string" ? m.content : parts(m.content).filter((p) => typeof p.text === "string").map((p) => p.text!).join("\n")).trim();
  if (text.startsWith("<summary>")) return "";
  const queries = [...text.matchAll(/<user_query>([\s\S]*?)<\/user_query>/g)].map((q) => q[1]!.trim()).filter(Boolean);
  if (queries.length) return queries.join("\n\n");
  return text.startsWith("<") ? "" : text;
}
