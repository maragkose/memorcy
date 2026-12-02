/**
 * Tool calls from any adapter, normalized: a short tool kind, the command or
 * files it implies, a one-line argument summary for search and display, and
 * scrubbed, capped argument and result text.
 */
import { scrubSecrets } from "../core/graph.ts";
import type { ToolCallEvent } from "../core/types.ts";
import type { ToolCallInput } from "../store/types.ts";

export type FileOp = "read" | "edit" | "write" | "delete";

export interface ToolMeaning {
  tool: string;
  command?: string;
  files: Array<{ path: string; op: FileOp }>;
  /** Short human form of the arguments: the command, path, pattern, or query. */
  summary: string;
}

const KIND: Record<string, string> = {
  shell: "shell", run_terminal_cmd: "shell", bash: "shell",
  read: "read", readfile: "read", read_file: "read", view: "read",
  write: "write", create: "write",
  strreplace: "edit", search_replace: "edit", edit_file: "edit", edit: "edit", applypatch: "edit", editnotebook: "edit", multiedit: "edit",
  delete: "delete", delete_file: "delete",
  grep: "search", rg: "search", glob: "search", semanticsearch: "search", codebase_search: "search", grep_search: "search", file_search: "search", list_dir: "search",
  websearch: "web", webfetch: "web", web_search: "web", fetch: "web",
  task: "task", subagent: "task",
  todowrite: "todo", askquestion: "ask", readlints: "lint", generateimage: "image",
  awaitshell: "shell-wait", await: "shell-wait",
  switchmode: "meta", createplan: "meta", getdynamictools: "meta", getmcptools: "meta", listmcpresources: "meta",
  // Copilot CLI
  apply_patch: "edit", read_bash: "shell-wait", write_bash: "shell-wait", stop_bash: "shell-wait", list_bash: "shell-wait",
  web_fetch: "web", fetch_copilot_cli_documentation: "web", ask_user: "ask", update_todo: "todo", read_agent: "task",
  report_intent: "meta", sql: "meta", session_store_sql: "meta",
  // VS Code Copilot Chat
  run_in_terminal: "shell", get_terminal_output: "shell-wait", copilot_readfile: "read", copilot_createfile: "write",
  copilot_replacestring: "edit", copilot_multireplacestring: "edit", copilot_insertedit: "edit", copilot_applypatch: "edit", vscode_editfile_internal: "edit",
  copilot_findtextinfiles: "search", copilot_findfiles: "search", copilot_searchcodebase: "search", copilot_listdirectory: "search",
  manage_todo_list: "todo", runsubagent: "task", texteditgroup: "edit", copilot_geterrors: "lint", copilot_getchangedfiles: "meta", copilot_runvscodecommand: "meta",
};

const FILE_OP: Record<string, FileOp> = { read: "read", write: "write", edit: "edit", delete: "delete" };
const PATH_KEYS = ["path", "file_path", "target_file", "target_notebook", "filePath", "filename"];
const SUMMARY_KEYS = ["command", "cmd", ...PATH_KEYS, "pattern", "glob_pattern", "query", "search_term", "url", "description", "prompt", "message"];

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

/** What a call means, independent of the tool that made it. */
export function interpretTool(name: string, args: unknown): ToolMeaning {
  const a = obj(args);
  // Cursor routes first-party tools through CallDynamicTool with namespace "cursor".
  if (name === "CallDynamicTool" && str(a.toolName)) {
    if (a.namespace === "cursor") return interpretTool(a.toolName as string, a.arguments);
    const inner = summarize(obj(a.arguments));
    return { tool: `mcp:${String(a.namespace ?? "?")}/${String(a.toolName)}`, files: [], summary: inner };
  }
  const tool = KIND[name.toLowerCase()] ?? name.toLowerCase();
  const files: ToolMeaning["files"] = [];
  let command: string | undefined;
  if (tool === "shell") command = str(a.command) ?? str(a.cmd) ?? str(a.script);
  const op = FILE_OP[tool];
  if (op) {
    for (const k of PATH_KEYS) if (str(a[k])) files.push({ path: a[k] as string, op });
    if (typeof args === "string" && args.includes("*** Begin Patch")) files.push(...patchFiles(args));
  }
  const listOp = op ?? (tool === "lint" ? "read" : undefined);
  if (listOp && Array.isArray(a.paths)) for (const p of a.paths) if (str(p)) files.push({ path: p as string, op: listOp });
  const summary = typeof args === "string" ? firstLine(args) : summarize(a);
  return { tool, ...(command ? { command } : {}), files, summary };
}

function patchFiles(patch: string): ToolMeaning["files"] {
  const out: ToolMeaning["files"] = [];
  for (const m of patch.matchAll(/^\*\*\* (Update|Add|Delete) File: (.+)$/gm)) {
    out.push({ path: m[2]!.trim(), op: m[1] === "Delete" ? "delete" : m[1] === "Add" ? "write" : "edit" });
  }
  return out;
}

function firstLine(s: string): string {
  return s.split("\n").find((l) => l.trim())?.trim().slice(0, 300) ?? "";
}

function summarize(a: Record<string, unknown>): string {
  for (const k of SUMMARY_KEYS) if (str(a[k])) return firstLine(a[k] as string);
  return "";
}

/** Keep the head and tail of long text, marking what was cut. */
/** The exit code a shell tool printed (Cursor `Exit code: N`, Copilot CLI `<exited with exit code N>`); the SQL in store/pg/patterns.ts matches the same forms. */
export function exitCode(result: string): number | undefined {
  const m = /Exit code: (\d+)/.exec(result) ?? /<exited with exit code (\d+)>/.exec(result);
  return m ? Number(m[1]) : undefined;
}

const ERROR_LINE = /^.*\b(error|fatal|failed|cannot|not found|no such file|does not exist|permission denied|undefined reference|traceback|timed out|no match|multiple matches)\b.*$/im;

/** The first line that reads like an error, numbers blanked so reruns group. */
export function errorLine(result: string): string | undefined {
  return ERROR_LINE.exec(result)?.[0].trim().replace(/\d+/g, "N").slice(0, 160);
}

/** The same line with paths blanked too, to group one error across files. */
export const withoutPaths = (line: string) => line.replace(/(?:~|\.{0,2})\/[^\s'"`:,)]+/g, "…");

/** A session's failed calls as `<args> → <error line>`, for its summary. */
export function failureLines(calls: Array<Pick<ToolCallInput, "tool" | "argsText" | "result" | "isError">>, max = 15): string[] {
  return calls
    .filter((c) => c.isError || (c.tool === "shell" && (exitCode(c.result) ?? 0) !== 0))
    .slice(0, max)
    .map((c) => {
      const err = errorLine(c.result);
      return `${c.argsText || c.tool}${err ? ` → ${err}` : ""}`;
    });
}

export function capText(text: string, max: number): string {
  if (max <= 0 || text.length <= max) return text;
  let head = Math.floor(max * 0.75);
  let from = text.length - (max - head);
  if (isLowSurrogate(text, head)) head--;
  if (isLowSurrogate(text, from)) from++;
  return `${text.slice(0, head)}\n… [${from - head} characters elided] …\n${text.slice(from)}`;
}

function isLowSurrogate(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  return c >= 0xdc00 && c <= 0xdfff;
}

/** Scrub every string in a JSON value and cap each at `max` characters. */
function cleanArgs(v: unknown, max: number, depth = 0): unknown {
  if (typeof v === "string") return capText(scrubSecrets(v), max);
  if (depth > 6 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => cleanArgs(x, max, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanArgs(x, max, depth + 1)]));
}

export function resultText(result: unknown): string {
  if (result === undefined || result === null) return "";
  return typeof result === "string" ? result : JSON.stringify(result);
}

/** A tool call ready to store. `seq` orders calls within the session. */
export function toolCallRow(e: ToolCallEvent, seq: number, ts: string | undefined, resultMax: number): { row: ToolCallInput; meaning: ToolMeaning } {
  const meaning = interpretTool(e.name, e.args);
  const full = resultText(e.result);
  return {
    meaning,
    row: {
      callId: e.callId,
      seq,
      ...(ts ? { ts } : {}),
      tool: meaning.tool,
      name: e.name,
      args: cleanArgs(e.args, 2048),
      argsText: scrubSecrets(meaning.summary),
      result: capText(scrubSecrets(full), resultMax),
      resultBytes: Buffer.byteLength(full),
      isError: e.isError,
      ...(e.ref ? { ref: e.ref } : {}),
    },
  };
}
