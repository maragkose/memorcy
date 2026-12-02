/**
 * Ways-of-working inference (Layer 2).
 *
 * Runs extractors once globally and once per project that clears the session
 * floor, then copies pin/mute prefs onto the drafts. Labels are statistics;
 * `action` is the standing instruction that digest and resume send to agents.
 */
import type { Config } from "../core/config.ts";
import { log } from "../core/log.ts";
import type { NodeRef, Store } from "../store/index.ts";
import type { ToolOutcome } from "../store/types.ts";
import { errorLine, withoutPaths } from "../ingest/tools.ts";
import { catalogWithExtra, libAction, matchLib } from "./catalog.ts";
import { GLOBAL_SCOPE, scopedKey } from "./keys.ts";
import { loadPrefs, resolvePref } from "./prefs.ts";
import type { Draft, EvidenceItem } from "./types.ts";

const clip = (x: number): number => Math.max(0, Math.min(1, x));
const round2 = (x: number): number => Math.round(x * 100) / 100;

function toIso(v: unknown): string | undefined {
  if (!v) return undefined;
  const d = v instanceof Date ? v : new Date(v as string);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Recency weight in [0,1]: 1 = now, 0.5 at one half-life, ~0 for very old. */
function recency(lastIso: string | undefined, halflifeDays: number): number {
  if (!lastIso) return 0.6;
  const ageDays = (Date.now() - new Date(lastIso).getTime()) / 86_400_000;
  if (!Number.isFinite(ageDays) || ageDays < 0) return 1;
  return Math.pow(0.5, ageDays / Math.max(1, halflifeDays));
}

const maxIso = (a?: string, b?: string): string | undefined =>
  !a ? b : !b ? a : a > b ? a : b;

const CODE_LANG: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript", py: "Python",
  go: "Go", rs: "Rust", java: "Java", c: "C", h: "C", cpp: "C++", hpp: "C++", cc: "C++",
  sh: "Shell", bash: "Shell", sql: "SQL", rb: "Ruby", php: "PHP", cs: "C#", kt: "Kotlin",
  swift: "Swift", scala: "Scala",
};

const DOC_LANG: Record<string, string> = {
  md: "Markdown", markdown: "Markdown", rst: "reStructuredText", org: "Org", txt: "Plain text",
  json: "JSON", yaml: "YAML", yml: "YAML",
};

function extOf(path: string): string {
  return path.split(".").pop()?.toLowerCase() ?? "";
}

function codeLangOf(path: string): string | undefined {
  return CODE_LANG[extOf(path)];
}

function docLangOf(path: string): string | undefined {
  return DOC_LANG[extOf(path)];
}

function isCodeFile(path: string): boolean {
  return Boolean(codeLangOf(path));
}

interface FileBag { id: unknown; ts?: string; files: string[] }
interface CmdBag { id: unknown; ts?: string; text: string }
interface DecisionBag { id: unknown; ts?: string; text: string; kind: string }
interface CommitBag { id: unknown; ts?: string; message: string; files: string[] }

interface SessionRow {
  id: unknown;
  ts?: unknown;
  project?: string;
  files?: string[];
  commands?: Array<{ id?: unknown; text?: string } | string>;
  decisions?: Array<{ id?: unknown; text?: string; kind?: string }>;
  prompts?: string[];
}

interface CommitRow {
  id: unknown;
  ts?: unknown;
  project?: string;
  message?: string;
  files?: string[];
}

interface GraphSlice {
  files: FileBag[];
  commands: CmdBag[];
  decisions: DecisionBag[];
  commits: CommitBag[];
  prompts: string[];
  sessions: EvidenceItem[];
  tools: ToolOutcome[];
}

interface Evidence {
  sessions: SessionRow[];
  commits: CommitRow[];
  documents: Array<{ project?: string; decisions?: Array<{ id?: unknown; text?: string; kind?: string }> }>;
  tools: ToolOutcome[];
}

function asTextList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && Boolean(x));
}

function flattenFiles(v: unknown): string[] {
  return asTextList(v).filter(Boolean);
}

function flattenCommands(v: unknown): Array<{ id?: unknown; text?: string }> {
  if (!Array.isArray(v)) return [];
  const out: Array<{ id?: unknown; text?: string }> = [];
  for (const c of v) {
    if (Array.isArray(c)) out.push(...flattenCommands(c));
    else if (typeof c === "string") out.push({ text: c });
    else if (c && typeof c === "object" && "text" in (c as object)) {
      out.push(c as { id?: unknown; text?: string });
    }
  }
  return out;
}

function flattenDecisions(v: unknown): Array<{ id?: unknown; text?: string; kind?: string }> {
  if (!Array.isArray(v)) return [];
  return v.filter((d) => d && typeof d === "object") as Array<{ id?: unknown; text?: string; kind?: string }>;
}

function inScope(project: string | undefined, scope: string): boolean {
  if (scope === GLOBAL_SCOPE) return true;
  return (project ?? "") === scope;
}

function sliceFor(ev: Evidence, scope: string, cmdsFromProse: boolean): GraphSlice {
  const sess = ev.sessions.filter((s) => inScope(s.project, scope));
  const comm = ev.commits.filter((c) => inScope(c.project, scope));
  const files: FileBag[] = [];
  const commands: CmdBag[] = [];
  const decisions: DecisionBag[] = [];
  const commits: CommitBag[] = [];
  const prompts: string[] = [];
  const sessions: EvidenceItem[] = [];
  for (const s of sess) {
    const ts = toIso(s.ts);
    sessions.push({ id: s.id, ts });
    files.push({ id: s.id, ts, files: flattenFiles(s.files) });
    for (const c of flattenCommands(s.commands)) {
      if (!c.text) continue;
      commands.push({ id: c.id ?? s.id, ts, text: c.text });
    }
    for (const d of flattenDecisions(s.decisions)) {
      if (!d.text) continue;
      decisions.push({ id: d.id ?? s.id, ts, text: d.text, kind: d.kind ?? "decision" });
    }
    if (cmdsFromProse) prompts.push(...asTextList(s.prompts));
  }
  for (const c of comm) {
    const ts = toIso(c.ts);
    files.push({ id: c.id, ts, files: flattenFiles(c.files) });
    commits.push({ id: c.id, ts, message: c.message ?? "", files: flattenFiles(c.files) });
  }
  for (const d of ev.documents) {
    if (!inScope(d.project, scope)) continue;
    for (const dec of flattenDecisions(d.decisions)) {
      if (!dec.text) continue;
      decisions.push({ id: dec.id, text: dec.text, kind: dec.kind ?? "decision" });
    }
  }
  const tools = ev.tools.filter((t) => inScope(t.project, scope));
  return { files, commands, decisions, commits, prompts, sessions, tools };
}

function scopeLabel(scope: string): string {
  return scope === GLOBAL_SCOPE ? "" : ` in ${scope}`;
}

function langAction(lang: string, scope: string): string {
  if (scope === GLOBAL_SCOPE) {
    return `Prefer ${lang} for new work; do not introduce a new language unless asked.`;
  }
  return `In this repo prefer ${lang}; do not introduce a new language unless asked.`;
}

/** Language/tech preferences. Docs/config extensions are ranked separately. */
function techLanguages(slice: GraphSlice, scope: string, halflife: number): Draft[] {
  let withCode = 0;
  let withAny = 0;
  const byCode = new Map<string, { evidence: EvidenceItem[]; last?: string; first?: string }>();
  const byDoc = new Map<string, { evidence: EvidenceItem[]; last?: string; first?: string }>();
  for (const it of slice.files) {
    const code = new Set<string>();
    const docs = new Set<string>();
    for (const f of it.files) {
      const c = codeLangOf(f);
      if (c) code.add(c);
      const d = docLangOf(f);
      if (d) docs.add(d);
    }
    if (code.size + docs.size === 0) continue;
    withAny++;
    const ev: EvidenceItem = { id: it.id, ts: it.ts };
    if (code.size > 0) {
      withCode++;
      for (const l of code) {
        const e = byCode.get(l) ?? { evidence: [] };
        e.evidence.push(ev);
        e.last = maxIso(e.last, it.ts);
        e.first = e.first && it.ts ? (e.first < it.ts ? e.first : it.ts) : (e.first ?? it.ts);
        byCode.set(l, e);
      }
    }
    for (const l of docs) {
      const e = byDoc.get(l) ?? { evidence: [] };
      e.evidence.push(ev);
      e.last = maxIso(e.last, it.ts);
      e.first = e.first && it.ts ? (e.first < it.ts ? e.first : it.ts) : (e.first ?? it.ts);
      byDoc.set(l, e);
    }
  }
  const drafts: Draft[] = [];
  const denom = withCode || withAny;
  if (denom === 0) return drafts;
  for (const [lang, e] of byCode) {
    const support = e.evidence.length;
    if (support < 2) continue;
    const share = support / (withCode || denom);
    const pct = Math.round(share * 100);
    drafts.push({
      kind: "tech",
      key: scopedKey(`tech:language:${lang.toLowerCase()}`, scope),
      label: `Works in ${lang} (${pct}% of tracked work${scopeLabel(scope)})`,
      action: langAction(lang, scope),
      symbol: "→",
      support,
      score: clip(share * recency(e.last, halflife)),
      scope,
      firstSeen: e.first,
      lastSeen: e.last,
      evidence: e.evidence,
    });
  }
  if (withAny > 0) {
    for (const [lang, e] of byDoc) {
      const support = e.evidence.length;
      if (support < 2) continue;
      const share = support / withAny;
      const pct = Math.round(share * 100);
      const slug = lang.toLowerCase().replace(/[^a-z0-9]+/g, "");
      drafts.push({
        kind: "tech",
        key: scopedKey(`tech:docs:${slug}`, scope),
        label: `Writes ${lang} (${pct}% of tracked files${scopeLabel(scope)})`,
        action: `Specs and notes are ${lang}; that is not a coding-language preference.`,
        symbol: "→",
        support,
        score: clip(share * recency(e.last, halflife)),
        scope,
        firstSeen: e.first,
        lastSeen: e.last,
        evidence: e.evidence,
      });
    }
  }
  return drafts;
}

function activityRhythm(slice: GraphSlice, scope: string, halflife: number): Draft[] {
  const timed = slice.sessions.filter((r) => r.ts).map((r) => ({ id: r.id, ts: r.ts! }));
  if (timed.length < 5) return [];
  const periods: Record<string, { evidence: EvidenceItem[]; last?: string }> = {
    morning: { evidence: [] }, afternoon: { evidence: [] }, evening: { evidence: [] }, night: { evidence: [] },
  };
  const nameOf = (h: number) => (h >= 5 && h < 12 ? "morning" : h < 17 ? "afternoon" : h < 22 ? "evening" : "night");
  for (const it of timed) {
    const h = new Date(it.ts).getHours();
    const p = periods[nameOf(h)]!;
    p.evidence.push({ id: it.id, ts: it.ts });
    p.last = maxIso(p.last, it.ts);
  }
  let top: [string, { evidence: EvidenceItem[]; last?: string }] | undefined;
  for (const entry of Object.entries(periods)) {
    if (!top || entry[1].evidence.length > top[1].evidence.length) top = entry;
  }
  if (!top || top[1].evidence.length === 0) return [];
  const support = top[1].evidence.length;
  const share = support / timed.length;
  return [{
    kind: "workflow",
    key: scopedKey("workflow:rhythm", scope),
    label: `Most active in the ${top[0]}`,
    action: `Most sessions start in the ${top[0]}. Not a constraint.`,
    symbol: "→",
    support,
    score: clip(share * recency(top[1].last, halflife)),
    scope,
    lastSeen: top[1].last,
    evidence: top[1].evidence,
  }];
}

const normKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);

const BOILERPLATE = /^(briefly inform|do not write|to-?do'?s? from the plan|next step|follow[- ]?up|note that this will be used)/i;

function recurringDecisions(slice: GraphSlice, scope: string): Draft[] {
  const groups = new Map<string, { text: string; kind: string; evidence: EvidenceItem[] }>();
  for (const r of slice.decisions) {
    const text = (r.text ?? "").replace(/^[-*]\s+/, "").trim();
    if (text.length < 12) continue;
    if (BOILERPLATE.test(text)) continue;
    const key = normKey(text);
    if (!key) continue;
    const g = groups.get(key) ?? { text, kind: r.kind, evidence: [] };
    if (text.length < g.text.length) g.text = text;
    g.evidence.push({ id: r.id, ts: r.ts });
    groups.set(key, g);
  }
  const drafts: Draft[] = [];
  for (const g of groups.values()) {
    const support = g.evidence.length;
    if (support < 3) continue;
    const symbol = g.kind === "gotcha" ? "⚠" : g.kind === "todo" ? "☐" : "→";
    const prefix = g.kind === "gotcha" ? "Known trap:" : g.kind === "todo" ? "Standing TODO:" : "Standing decision:";
    const label = g.text.replace(/\s+/g, " ").slice(0, 160);
    drafts.push({
      kind: "recurring_decision",
      key: scopedKey(`recurring:${normKey(g.text)}`, scope),
      label,
      action: `${prefix} ${label}`,
      symbol,
      score: clip(Math.min(0.6, 0.4 + 0.03 * (support - 3))),
      support,
      scope,
      evidence: g.evidence,
    });
  }
  return drafts;
}

function commitConventions(slice: GraphSlice, scope: string, halflife: number): Draft[] {
  const items = slice.commits.filter((r) => (r.message ?? "").trim());
  if (items.length < 10) return [];
  let cap = 0;
  let prefix = 0;
  let last: string | undefined;
  const capEv: EvidenceItem[] = [];
  const prefixEv: EvidenceItem[] = [];
  for (const r of items) {
    const first = (r.message ?? "").split("\n")[0]!.trim();
    const ev: EvidenceItem = { id: r.id, ts: r.ts };
    if (/^[A-Z]/.test(first)) {
      cap++;
      capEv.push(ev);
    }
    if (/^[a-z]+(\([^)]*\))?:/.test(first)) {
      prefix++;
      prefixEv.push(ev);
    }
    last = maxIso(last, r.ts);
  }
  const n = items.length;
  const capRatio = cap / n;
  const prefixRatio = prefix / n;
  let label: string | undefined;
  let action: string | undefined;
  let ratio = 0;
  let evidence: EvidenceItem[] = [];
  if (prefixRatio > 0.6) {
    label = "Commit style: conventional prefixes (type: subject)";
    action = "Commit messages: conventional `type:` prefixes.";
    ratio = prefixRatio;
    evidence = prefixEv;
  } else if (capRatio > 0.6 && prefixRatio < 0.3) {
    label = "Commit style: capitalized subject, no prefixes";
    action = "Commit messages: capitalized subject, no `type:` prefixes.";
    ratio = capRatio;
    evidence = capEv;
  }
  if (!label || !action) return [];
  return [{
    kind: "convention",
    key: scopedKey("convention:commit", scope),
    label,
    action,
    symbol: "→",
    support: n,
    score: clip(ratio * recency(last, halflife)),
    scope,
    lastSeen: last,
    evidence,
  }];
}

const WRAPPERS = new Set(["sudo", "npx", "git", "npm", "pnpm", "yarn", "bun", "cargo", "python", "python3", "pip", "pip3"]);

/** argv0, plus argv1 for wrappers. Aliases collapse search/test/pkg families. */
export function normalizeCommand(text: string): string {
  const parts = text.trim().split(/\s+/);
  let i = 0;
  while (i < parts.length && /^\w+=/.test(parts[i]!)) i++;
  let a0 = (parts[i] ?? "").split("/").pop() ?? "";
  a0 = a0.replace(/\.exe$/i, "");
  if (!a0) return "";
  const rest = parts.slice(i + 1);
  if ((a0 === "python" || a0 === "python3") && rest.includes("-m")) {
    const mod = rest[rest.indexOf("-m") + 1] ?? "";
    if (mod === "pytest") return "pytest";
    if (mod) return `${a0} -m ${mod}`;
  }
  const a1 = rest.find((p) => !p.startsWith("-")) ?? "";
  if (WRAPPERS.has(a0) && a1) return `${a0} ${a1}`;
  return a0;
}

function familyOf(norm: string): { family: string; tool: string } | undefined {
  const t = norm.toLowerCase();
  if (t === "rg" || t === "ripgrep") return { family: "search", tool: "rg" };
  if (t === "grep" || t === "egrep" || t === "fgrep") return { family: "search", tool: "grep" };
  if (t === "pytest" || t === "python -m pytest") return { family: "test", tool: "pytest" };
  if (t === "cargo test") return { family: "test", tool: "cargo test" };
  if (t === "npm test" || t === "pnpm test" || t === "yarn test" || t === "bun test") {
    return { family: "test", tool: t };
  }
  if (t === "go test" || t === "ctest") return { family: "test", tool: t };
  if (t === "npm" || t.startsWith("npm ")) return { family: "pkg", tool: "npm" };
  if (t === "yarn" || t.startsWith("yarn ")) return { family: "pkg", tool: "yarn" };
  if (t === "pnpm" || t.startsWith("pnpm ")) return { family: "pkg", tool: "pnpm" };
  if (t === "bun" || t.startsWith("bun ")) return { family: "pkg", tool: "bun" };
  if (t === "cargo" || t.startsWith("cargo ")) return { family: "pkg-rust", tool: "cargo" };
  return undefined;
}

function mineProse(prompts: string[]): string[] {
  const out: string[] = [];
  for (const p of prompts) {
    for (const m of p.matchAll(/```(?:bash|sh)\n([\s\S]*?)```/g)) {
      for (const line of (m[1] ?? "").split("\n")) {
        const t = line.trim().replace(/^\$\s+/, "");
        if (t && !t.startsWith("#")) out.push(t);
      }
    }
    for (const line of p.split("\n")) {
      const m = line.match(/^\s*\$\s+(\S.*)$/);
      if (m?.[1]) out.push(m[1].trim());
    }
  }
  return out;
}

function commandDrafts(slice: GraphSlice, scope: string, halflife: number, fromProse: boolean): Draft[] {
  let bags = slice.commands;
  if (bags.length === 0 && fromProse) {
    bags = mineProse(slice.prompts).map((text) => ({ id: text, text }));
  }
  if (bags.length === 0) return [];

  const byFamily = new Map<string, Map<string, { n: number; last?: string; evidence: EvidenceItem[] }>>();
  for (const b of bags) {
    const fam = familyOf(normalizeCommand(b.text));
    if (!fam) continue;
    const tools = byFamily.get(fam.family) ?? new Map();
    const e = tools.get(fam.tool) ?? { n: 0, evidence: [] };
    e.n++;
    e.last = maxIso(e.last, b.ts);
    e.evidence.push({ id: b.id, ts: b.ts });
    tools.set(fam.tool, e);
    byFamily.set(fam.family, tools);
  }

  const drafts: Draft[] = [];
  const search = byFamily.get("search");
  if (search) {
    const rg = search.get("rg");
    const grep = search.get("grep");
    const rgN = rg?.n ?? 0;
    const grepN = grep?.n ?? 0;
    if (rg && rgN >= 5 && rgN >= 3 * Math.max(1, grepN)) {
      drafts.push({
        kind: "tech",
        key: scopedKey("tech:cmd:search", scope),
        label: grepN > 0 ? `Uses \`rg\` more than \`grep\`` : `Uses \`rg\` for search`,
        action: "Search the tree with `rg`, not `grep`.",
        symbol: "→",
        support: rgN,
        score: clip((rgN / (rgN + grepN)) * recency(rg.last, halflife)),
        scope,
        lastSeen: rg.last,
        evidence: rg.evidence,
      });
    }
  }

  const tests = byFamily.get("test");
  if (tests) {
    let top: [string, { n: number; last?: string; evidence: EvidenceItem[] }] | undefined;
    let total = 0;
    for (const entry of tests) {
      total += entry[1].n;
      if (!top || entry[1].n > top[1].n) top = entry;
    }
    if (top && top[1].n >= 5 && top[1].n / total >= 0.5) {
      drafts.push({
        kind: "tech",
        key: scopedKey("tech:cmd:test", scope),
        label: `Tests with \`${top[0]}\``,
        action: `Tests in this repo: \`${top[0]}\`.`,
        symbol: "→",
        support: top[1].n,
        score: clip((top[1].n / total) * recency(top[1].last, halflife)),
        scope,
        lastSeen: top[1].last,
        evidence: top[1].evidence,
      });
    }
  }

  const pkg = byFamily.get("pkg");
  if (pkg) {
    let top: [string, { n: number; last?: string; evidence: EvidenceItem[] }] | undefined;
    let total = 0;
    for (const entry of pkg) {
      total += entry[1].n;
      if (!top || entry[1].n > top[1].n) top = entry;
    }
    if (top && top[1].n >= 5 && top[1].n / total >= 0.6 && pkg.size >= 1) {
      const rivals = [...pkg.keys()].filter((k) => k !== top![0]);
      const vs = rivals.length ? `, not \`${rivals[0]}\`` : "";
      drafts.push({
        kind: "tech",
        key: scopedKey("tech:cmd:node", scope),
        label: `Package runner: \`${top[0]}\``,
        action: `Install and run with \`${top[0]}\`${vs}.`,
        symbol: "→",
        support: top[1].n,
        score: clip((top[1].n / total) * recency(top[1].last, halflife)),
        scope,
        lastSeen: top[1].last,
        evidence: top[1].evidence,
      });
    }
  }
  return drafts;
}

/** Commands whose non-zero exit usually means "nothing found", not a failure. */
const NO_MATCH = new Set([
  "grep", "egrep", "fgrep", "rg", "ls", "find", "fd", "cat", "echo", "test", "[", "which", "command", "type",
  "pgrep", "pkill", "kill", "diff", "cmp", "head", "tail", "wc", "ps", "stat", "file", "sleep", "true", "false", "git grep", "git diff",
]);
/** Tool kinds whose outcome says nothing about the work. */
const QUIET_TOOLS = new Set(["meta", "todo", "shell-wait"]);

/** The step that decides a shell line's exit code: the last `&&`/`;` step that is not `cd`, `export` or `source`. */
export function mainCommand(line: string): string {
  const steps = line
    .split(/&&|\|\||;/)
    .map((x) => x.trim().replace(/^\(+/, "").trim())
    .filter((x) => x && !/^(cd|export|source|set|pushd|popd)\b/.test(x));
  return (steps.at(-1) ?? "").split("|")[0]!.trim();
}

/** The last stage of a pipeline, whose exit code the shell reports; "" when there is no pipe. */
function lastPipe(line: string): string {
  const stages = line.split(/(?<![|])\|(?![|])/);
  return stages.length > 1 ? stages.at(-1)!.trim() : "";
}

/**
 * Commands and tools that fail often become known traps, with their most
 * common error. Shell groups by command; other tools by kind (edit, search, …).
 */
interface ToolGroup { label: string; runs: number; fails: number; last?: string; evidence: EvidenceItem[]; errors: Map<string, number>; shell: boolean }

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

/** The error behind at least 30% (and 3) of the failures: the exact line if one is that common, else one with paths blanked. */
function commonError(errors: Map<string, number>, fails: number): string | undefined {
  const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1])[0];
  const loose = new Map<string, number>();
  for (const [line, n] of errors) loose.set(withoutPaths(line), (loose.get(withoutPaths(line)) ?? 0) + n);
  for (const [line, n] of [top(errors), top(loose)].filter((x) => x !== undefined)) if (n >= 3 && n / fails >= 0.3) return line;
  return undefined;
}

export function toolDrafts(slice: GraphSlice, scope: string, halflife: number): Draft[] {
  const groups = new Map<string, ToolGroup>();
  for (const t of slice.tools) {
    if (QUIET_TOOLS.has(t.tool)) continue;
    const shell = t.tool === "shell";
    const label = shell ? normalizeCommand(mainCommand(t.args)) : t.tool;
    if (!label || (shell && (NO_MATCH.has(label) || NO_MATCH.has(normalizeCommand(lastPipe(t.args)))))) continue;
    const g: ToolGroup = groups.get(label) ?? { label, runs: 0, fails: 0, evidence: [], errors: new Map(), shell };
    g.runs++;
    if (t.failed) {
      const ts = toIso(t.ts);
      g.fails++;
      g.last = maxIso(g.last, ts);
      g.evidence.push({ id: { table: "session", id: t.session }, ts });
      const err = t.result ? errorLine(t.result) : undefined;
      if (err) bump(g.errors, err);
    }
    groups.set(label, g);
  }
  const drafts: Draft[] = [];
  for (const g of groups.values()) {
    const rate = g.fails / g.runs;
    if (g.shell ? g.fails < 5 || rate < 0.2 : g.fails < 10 || rate < 0.05) continue;
    const err = commonError(g.errors, g.fails);
    const common = err ? `, most often with \`${err}\`` : "";
    const what = g.shell ? `\`${g.label}\`` : `${g.label} calls`;
    const pct = Math.round(rate * 100);
    drafts.push({
      kind: "gotcha",
      key: scopedKey(`gotcha:tool:${g.label}`, scope),
      label: `${what} ${g.shell ? "fails" : "fail"} in ${pct}% of ${g.runs} runs${scopeLabel(scope)}`,
      action: `Known trap: ${what} failed in ${g.fails} of ${g.runs} runs${common}.`,
      symbol: "⚠",
      support: g.fails,
      // A common command with a modest failure rate is not a trap: weigh the rate as well as the count.
      score: clip(Math.min(1, 2 * rate) * Math.min(1, g.fails / 10) * recency(g.last, halflife)),
      scope,
      lastSeen: g.last,
      evidence: g.evidence,
    });
  }
  return drafts;
}

function libraryDrafts(slice: GraphSlice, scope: string, halflife: number, extra: string[]): Draft[] {
  const catalog = catalogWithExtra(extra);
  const byLib = new Map<string, { e: ReturnType<typeof catalogWithExtra>[number]; evidence: EvidenceItem[]; last?: string; files: Set<string> }>();
  const matchedFiles = new Set<string>();
  for (const bag of slice.files) {
    for (const f of bag.files) {
      const hit = matchLib(f, catalog);
      if (!hit) continue;
      matchedFiles.add(f);
      const g = byLib.get(hit.id) ?? { e: hit, evidence: [] as EvidenceItem[], last: undefined as string | undefined, files: new Set<string>() };
      g.evidence.push({ id: bag.id, ts: bag.ts });
      g.last = maxIso(g.last, bag.ts);
      g.files.add(f);
      byLib.set(hit.id, g);
    }
  }
  const denom = matchedFiles.size;
  if (denom === 0) return [];
  const drafts: Draft[] = [];
  for (const [id, g] of byLib) {
    const support = g.files.size;
    if (support < 3) continue;
    const share = support / denom;
    const pct = Math.round(share * 100);
    drafts.push({
      kind: "tech",
      key: scopedKey(`tech:lib:${id}`, scope),
      label: `${g.e.name} in ${pct}% of catalog-matched files${scopeLabel(scope)}`,
      action: libAction(g.e),
      symbol: "→",
      support,
      score: clip(share * recency(g.last, halflife)),
      scope,
      lastSeen: g.last,
      evidence: g.evidence,
    });
  }
  return drafts;
}

function posix(p: string): string {
  return p.replace(/\\/g, "/");
}

function testKind(path: string): "colocate" | "dunder" | "test_dir" | undefined {
  const n = posix(path);
  if (n.includes("/__tests__/")) return "dunder";
  if (/(^|\/)tests?\//.test(n)) return "test_dir";
  if (/\.(test|spec)\.[^.]+$/.test(n) || /_test\.(cpp|cc|c|cxx|h|hpp|go)$/.test(n)) return "colocate";
  return undefined;
}

function layoutDrafts(slice: GraphSlice, scope: string, halflife: number): Draft[] {
  if (scope === GLOBAL_SCOPE) return [];
  const paths = new Set<string>();
  const evidence: EvidenceItem[] = [];
  let last: string | undefined;
  for (const bag of slice.files) {
    for (const f of bag.files) paths.add(posix(f));
    if (bag.files.length) {
      evidence.push({ id: bag.id, ts: bag.ts });
      last = maxIso(last, bag.ts);
    }
  }
  if (paths.size < 20) return [];
  const drafts: Draft[] = [];
  const code = [...paths].filter(isCodeFile);
  const underSrc = code.filter((p) => /(^|\/)src\//.test(p)).length;
  if (code.length > 0 && underSrc / code.length >= 0.5) {
    drafts.push({
      kind: "convention",
      key: scopedKey("convention:layout:src", scope),
      label: "Source under `src/`",
      action: "Put new code under `src/<area>/`.",
      symbol: "→",
      support: underSrc,
      score: clip((underSrc / code.length) * recency(last, halflife)),
      scope,
      lastSeen: last,
      evidence,
    });
  }

  const tests = [...paths].map((p) => ({ p, k: testKind(p) })).filter((x) => x.k);
  if (tests.length >= 3) {
    const counts = { colocate: 0, dunder: 0, test_dir: 0 };
    for (const t of tests) counts[t.k!]++;
    const top = (Object.entries(counts) as Array<["colocate" | "dunder" | "test_dir", number]>).sort((a, b) => b[1] - a[1])[0]!;
    if (top[1] / tests.length >= 0.5) {
      const label =
        top[0] === "colocate" ? "Tests alongside sources" :
        top[0] === "dunder" ? "Tests under `__tests__/`" :
        "Tests under `test/`";
      const action =
        top[0] === "colocate" ? "Colocate tests with the source." :
        top[0] === "dunder" ? "Put tests under `__tests__/`." :
        "Put tests under `test/` (or `tests/`).";
      drafts.push({
        kind: "convention",
        key: scopedKey("convention:layout:tests", scope),
        label,
        action,
        symbol: "→",
        support: top[1],
        score: clip((top[1] / tests.length) * recency(last, halflife)),
        scope,
        lastSeen: last,
        evidence,
      });
    }
  }

  const headers = [...paths].filter((p) => /\.(h|hpp|hh)$/.test(p));
  const cpps = [...paths].filter((p) => /\.(cpp|cc|cxx)$/.test(p));
  if (headers.length >= 5 && cpps.length >= 5) {
    const inInclude = headers.filter((p) => /(^|\/)include\//.test(p)).length;
    if (inInclude / headers.length >= 0.5) {
      drafts.push({
        kind: "convention",
        key: scopedKey("convention:layout:headers", scope),
        label: "Headers under `include/`",
        action: "Keep headers under `include/`.",
        symbol: "→",
        support: inInclude,
        score: clip((inInclude / headers.length) * recency(last, halflife)),
        scope,
        lastSeen: last,
        evidence,
      });
    } else {
      const beside = headers.filter((h) => {
        const dir = h.slice(0, h.lastIndexOf("/"));
        const stem = (h.split("/").pop() ?? "").replace(/\.(h|hpp|hh)$/, "");
        return cpps.some((c) => c.startsWith(`${dir}/`) && (c.split("/").pop() ?? "").replace(/\.(cpp|cc|cxx)$/, "") === stem);
      }).length;
      if (beside / headers.length >= 0.5) {
        drafts.push({
          kind: "convention",
          key: scopedKey("convention:layout:headers", scope),
          label: "Headers beside `.cpp`",
          action: "Keep headers next to their `.cpp` files.",
          symbol: "→",
          support: beside,
          score: clip((beside / headers.length) * recency(last, halflife)),
          scope,
          lastSeen: last,
          evidence,
        });
      }
    }
  }

  const specFiles = [...paths].filter((p) => /(^|\/)docs?\//.test(p) && /\.(md|markdown|rst|org)$/.test(p));
  if (specFiles.length >= 5) {
    drafts.push({
      kind: "convention",
      key: scopedKey("convention:layout:docs", scope),
      label: "Specs under `doc/`",
      action: "Put specs under `doc/` (or `docs/`).",
      symbol: "→",
      support: specFiles.length,
      score: clip(Math.min(1, specFiles.length / 20) * recency(last, halflife)),
      scope,
      lastSeen: last,
      evidence,
    });
  }
  return drafts;
}

function extract(slice: GraphSlice, scope: string, cfg: Config, half: number): Draft[] {
  const out: Draft[] = [
    ...techLanguages(slice, scope, half),
    ...activityRhythm(slice, scope, half),
    ...recurringDecisions(slice, scope),
    ...commitConventions(slice, scope, half),
  ];
  if (cfg.patterns.commands) {
    out.push(...commandDrafts(slice, scope, half, cfg.patterns.cmdsFromProse));
  }
  if (cfg.patterns.libs) {
    out.push(...libraryDrafts(slice, scope, half, cfg.patterns.libsExtra));
  }
  if (cfg.patterns.layout) {
    out.push(...layoutDrafts(slice, scope, half));
  }
  if (cfg.patterns.tools) {
    out.push(...toolDrafts(slice, scope, half));
  }
  return out;
}

const EVIDENCE_CAP = 25;

function isNodeRef(v: unknown): v is NodeRef {
  return typeof v === "object" && v !== null && typeof (v as NodeRef).table === "string" && typeof (v as NodeRef).id === "string";
}

/** Most recent evidence first. Ids mined from prompt prose are plain strings with no record behind them. */
function newestRefs(evidence: EvidenceItem[], cap = EVIDENCE_CAP): NodeRef[] {
  const sorted = [...evidence].sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? ""));
  return sorted.slice(0, cap).map((e) => e.id).filter(isNodeRef);
}

function rollup(kept: Draft[]): Record<string, Array<{ key: string; label: string; action: string; score: number; support: number; symbol?: string; scope: string; pinned?: boolean }>> {
  const byKind: Record<string, Array<{ key: string; label: string; action: string; score: number; support: number; symbol?: string; scope: string; pinned?: boolean }>> = {};
  for (const d of kept) {
    if (d.muted) continue;
    (byKind[d.kind] ??= []).push({
      key: d.key,
      label: d.label,
      action: d.action,
      score: round2(d.score),
      support: d.support,
      symbol: d.symbol,
      scope: d.scope,
      pinned: d.pinned,
    });
  }
  return byKind;
}

export interface PatternStats {
  written: number;
  pruned: number;
}

/** Recompute all patterns and profile roll-ups. Prefs survive the clear. */
export async function computePatterns(store: Store, cfg: Config): Promise<PatternStats> {
  if (!cfg.patterns.enabled) return { written: 0, pruned: 0 };
  const half = cfg.patterns.halflifeDays;
  const prefs = await loadPrefs(store);
  const evidence: Evidence = {
    ...(await store.patterns.loadEvidence(cfg.patterns.cmdsFromProse)),
    tools: cfg.patterns.tools ? await store.patterns.toolOutcomes() : [],
  };

  const drafts: Draft[] = extract(sliceFor(evidence, GLOBAL_SCOPE, cfg.patterns.cmdsFromProse), GLOBAL_SCOPE, cfg, half);

  const byProject = new Map<string, number>();
  for (const s of evidence.sessions) {
    const p = s.project;
    if (!p) continue;
    byProject.set(p, (byProject.get(p) ?? 0) + 1);
  }
  for (const [project, n] of byProject) {
    if (n < cfg.patterns.minProjectSessions) continue;
    drafts.push(...extract(sliceFor(evidence, project, cfg.patterns.cmdsFromProse), project, cfg, half));
  }

  for (const d of drafts) {
    const pref = resolvePref(d.key, prefs);
    d.muted = pref.state === "mute";
    d.pinned = pref.state === "pin";
    if (pref.action) d.action = pref.action;
  }

  const kept = drafts.filter((d) => d.pinned || d.score >= cfg.patterns.minScore);
  const pruned = drafts.length - kept.length;
  kept.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.score - a.score);

  await store.patterns.clear();
  for (const d of kept) {
    await store.patterns.upsert(d, newestRefs(d.evidence));
  }

  const generated = new Date().toISOString();
  await store.patterns.setProfile({ generated, byKind: rollup(kept.filter((d) => d.scope === GLOBAL_SCOPE)) });
  const scopes = new Set(kept.filter((d) => d.scope !== GLOBAL_SCOPE).map((d) => d.scope));
  for (const scope of scopes) {
    await store.patterns.setProfile({ generated, scope, byKind: rollup(kept.filter((d) => d.scope === scope)) }, scope);
  }

  log.info(`patterns: ${kept.length} written, ${pruned} below min score`);
  return { written: kept.length, pruned };
}
