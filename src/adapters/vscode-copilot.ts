/**
 * VS Code Copilot Chat sessions:
 * `~/.config/Code/User/workspaceStorage/<ws>/chatSessions/<id>.json`, rewritten
 * whole on change, or `<id>.jsonl` (newer VS Code), a mutation log whose first
 * line is the full state. Each request is a user prompt; its markdown parts
 * joined are the response; `toolInvocationSerialized` parts are tool calls.
 * VS Code keeps no tool arguments or results beyond search hits, so calls carry
 * the command, the files, and the tool's own one-line message.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { Config } from "../core/config.ts";
import { fileUrlPath, projectSlug } from "../core/repos.ts";
import type { RawEvent, SessionRef } from "../core/types.ts";
import type { SourceAdapter } from "./types.ts";

type Json = Record<string, any>;

/** session file -> title and start; module-level because the daemon rebuilds adapters on every poll. */
const metaCache = new Map<string, { mtimeMs: number; size: number; title?: string; startedAt?: string }>();

const EDIT_TOOLS = new Set([
  "copilot_replaceString", "copilot_multiReplaceString", "copilot_insertEdit", "copilot_applyPatch", "vscode_editFile_internal",
]);

export class VscodeCopilotAdapter implements SourceAdapter {
  readonly id = "vscode-copilot";
  private readonly storage: string;

  constructor(private readonly cfg: Config) {
    this.storage = path.join(cfg.sources.vscodeUser, "workspaceStorage");
  }

  async *discover(): AsyncIterable<SessionRef> {
    for (const ws of await fsp.readdir(this.storage).catch(() => [] as string[])) {
      const dir = path.join(this.storage, ws, "chatSessions");
      const files = await fsp.readdir(dir).catch(() => [] as string[]);
      if (!files.length) continue;
      const project = await workspaceProject(path.join(this.storage, ws, "workspace.json"));
      for (const name of files) {
        const m = /^(.+)\.jsonl?$/.exec(name);
        if (!m) continue;
        const file = path.join(dir, name);
        const stat = await fsp.stat(file).catch(() => null);
        if (!stat?.isFile()) continue;
        let meta = metaCache.get(file);
        if (!meta || meta.mtimeMs !== stat.mtimeMs || meta.size !== stat.size) {
          const s = await readSession(file).catch(() => null);
          if (!s) continue;
          meta = {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            ...(typeof s.customTitle === "string" && s.customTitle ? { title: s.customTitle } : {}),
            ...(typeof s.creationDate === "number" ? { startedAt: new Date(s.creationDate).toISOString() } : {}),
          };
          metaCache.set(file, meta);
        }
        yield {
          tool: this.id,
          project,
          sessionId: m[1]!,
          sourcePath: file,
          startedAt: meta.startedAt ?? stat.birthtime.toISOString(),
          ...(meta.title ? { title: meta.title } : {}),
          mtime: stat.mtime.toISOString(),
        };
      }
    }
  }

  async *read(session: SessionRef): AsyncIterable<RawEvent> {
    const s = await readSession(session.sourcePath);
    const base = { tool: this.id, project: session.project, sessionId: session.sessionId };
    const rel = path.relative(this.cfg.sources.vscodeUser, session.sourcePath).split(path.sep).join("/");
    const fallbackTs = session.startedAt ?? new Date().toISOString();
    const requests: Json[] = Array.isArray(s.requests) ? s.requests : [];
    for (const [ri, r] of requests.entries()) {
      const ts = typeof r.timestamp === "number" ? new Date(r.timestamp).toISOString() : fallbackTs;
      const prompt = r.message?.text;
      if (typeof prompt === "string" && prompt.trim()) yield { ...base, ts, actor: "user", kind: "prompt", text: prompt };
      const parts: Json[] = Array.isArray(r.response) ? r.response.filter((p: unknown) => p && typeof p === "object") : [];
      const text = parts.filter((p) => !p.kind && typeof p.value === "string").map((p) => p.value).join("").trim();
      if (text) yield { ...base, ts, actor: "assistant", kind: "response", text };
      const claimed = new Set<number>();
      for (const [pi, p] of parts.entries()) {
        let call: { callId: string; name: string; args: Json; result?: string } | undefined;
        if (p.kind === "toolInvocationSerialized") {
          call = { callId: String(p.toolCallId ?? `${ri}:${pi}`), name: String(p.toolId ?? "unknown"), args: toolArgs(p) };
          if (EDIT_TOOLS.has(call.name) && !call.args.paths) {
            // The edited file is named by the edit parts that follow the call.
            const paths = new Set<string>();
            for (let j = pi + 1; j < parts.length && parts[j]!.kind !== "toolInvocationSerialized"; j++) {
              const edited = editPath(parts[j]!);
              if (edited) paths.add(edited), claimed.add(j);
            }
            if (paths.size) call.args.paths = [...paths];
          }
          const result = searchHits(p.resultDetails) ?? p.toolSpecificData?.terminalCommandOutput?.text;
          if (typeof result === "string") call.result = result;
        } else if (p.kind === "textEditGroup" && !claimed.has(pi)) {
          // Edits made by the chat itself, outside any tool call.
          const edited = editPath(p);
          if (edited) call = { callId: `${r.requestId ?? ri}:${pi}`, name: "textEditGroup", args: { paths: [edited] } };
        }
        if (!call) continue;
        yield {
          ...base,
          ts,
          actor: "tool",
          kind: "tool_call",
          call: { ...call, isError: false, ref: { source: "vscode-copilot", path: rel, request: ri, part: pi } },
        };
      }
    }
  }
}

/** The session state from a `.json` file, or replayed from a `.jsonl` mutation log. */
export async function readSession(file: string): Promise<Json> {
  const text = await fsp.readFile(file, "utf8");
  if (!file.endsWith(".jsonl")) return JSON.parse(text) as Json;
  let state: Json = {};
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const m = JSON.parse(line) as { kind: number; k?: Array<string | number>; v?: any; i?: number };
    if (m.kind === 0) {
      state = m.v;
      continue;
    }
    const keys = m.k ?? [];
    let parent: any = state;
    for (const k of keys.slice(0, -1)) parent = parent?.[k];
    const last = keys[keys.length - 1];
    if (parent == null || last === undefined) continue;
    if (m.kind === 1) parent[last] = m.v;
    else if (m.kind === 2) {
      const arr: unknown[] = Array.isArray(parent[last]) ? parent[last] : (parent[last] = []);
      if (typeof m.i === "number") arr.length = m.i;
      if (Array.isArray(m.v)) arr.push(...m.v);
    } else if (m.kind === 3) delete parent[last];
  }
  return state;
}

async function workspaceProject(file: string): Promise<string> {
  try {
    const ws = JSON.parse(await fsp.readFile(file, "utf8")) as Json;
    const uri = typeof ws.folder === "string" ? ws.folder : typeof ws.workspace === "string" ? ws.workspace.replace(/\.code-workspace$/, "") : undefined;
    return uri ? projectSlug(fileUrlPath(uri)) : "unknown";
  } catch {
    return "unknown";
  }
}

function toolArgs(p: Json): Json {
  const t = p.toolSpecificData;
  if (t?.kind === "terminal") {
    const command = t.commandLine?.toolEdited ?? t.commandLine?.original;
    return typeof command === "string" ? { command } : {};
  }
  const msg = p.pastTenseMessage ?? p.invocationMessage;
  const message = typeof msg === "string" ? msg : msg?.value;
  const paths = new Set<string>();
  for (const u of Object.values<Json>(msg?.uris ?? {})) if (u?.scheme === "file" && typeof u.path === "string") paths.add(u.path);
  return {
    ...(typeof message === "string" ? { message: message.replace(/\[\]\((file:\/\/[^)#]*)[^)]*\)/g, (_m, u: string) => fileUrlPath(u)) } : {}),
    ...(paths.size ? { paths: [...paths] } : {}),
  };
}

function editPath(p: Json): string | undefined {
  if (p.kind !== "textEditGroup" && !(p.kind === "codeblockUri" && p.isEdit)) return undefined;
  const u = p.uri;
  return u?.scheme === "file" && typeof u.path === "string" ? u.path : undefined;
}

/** Search tools keep their hits: one `path:line` per hit. */
function searchHits(details: unknown): string | undefined {
  if (!Array.isArray(details)) return undefined;
  const lines = details
    .map((d: Json) => (d?.uri?.path ? `${d.uri.path}${d.range?.startLineNumber ? `:${d.range.startLineNumber}` : ""}` : undefined))
    .filter(Boolean);
  return lines.length ? lines.join("\n") : undefined;
}
