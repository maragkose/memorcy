/**
 * MdcExporter — the no-MCP fallback.
 *
 * Renders recent session memory into an always-applied Cursor rule file
 * (`.mdc`). Any chat in any project then reads it automatically at start — no
 * MCP server, no tool call, no admin permission required. This is the same
 * mechanism cursor-mem / sessionmark use.
 *
 * The file is marked auto-generated; it is rewritten atomically each cycle.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Store } from "../store/index.ts";
import type { Config } from "../core/config.ts";
import { recentSessions, topPatterns, type DigestSession, type PatternHit } from "../core/queries.ts";
import { log } from "../core/log.ts";

const MAX_SUMMARY = 400;
const MAX_FILES = 8;
const MAX_DECISIONS = 4;
const MAX_DECISION = 160;

function dedupeDecisions(
  decisions: Array<{ text: string; kind?: string }>,
): Array<{ text: string; kind?: string }> {
  const seen = new Set<string>();
  const out: Array<{ text: string; kind?: string }> = [];
  for (const d of decisions) {
    if (!d?.text) continue;
    const key = d.text.replace(/\s+/g, " ").trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

export async function exportMdc(store: Store, cfg: Config): Promise<string> {
  const sessions = await recentSessions(store, cfg.mdc.limit);
  const globalPatterns = cfg.patterns.inDigest
    ? await topPatterns(store, { limit: cfg.patterns.digestLimit }).catch(() => [])
    : [];
  const byProject = groupByProject(sessions);
  const projectPatterns = new Map<string, PatternHit[]>();
  if (cfg.patterns.inDigest) {
    for (const project of byProject.keys()) {
      if (project === "(unscoped)") continue;
      const rows = await topPatterns(store, {
        limit: cfg.patterns.projectLimit,
        project,
        fillGlobal: false,
      }).catch(() => []);
      if (rows.length) projectPatterns.set(project, rows);
    }
  }
  const written: string[] = [];
  if (cfg.mdc.enabled) {
    await writeAtomic(cfg.mdc.path, render(sessions, globalPatterns, projectPatterns));
    written.push(cfg.mdc.path);
  }
  const plain = render(sessions, globalPatterns, projectPatterns, false);
  if (cfg.mdc.claude.enabled) {
    await writeAtomic(cfg.mdc.claude.path, plain);
    await ensureBlock(cfg.mdc.claude.claudeMd, `@${path.relative(path.dirname(cfg.mdc.claude.claudeMd), cfg.mdc.claude.path)}`);
    written.push(cfg.mdc.claude.path);
  }
  if (cfg.mdc.grok.enabled) {
    await ensureBlock(cfg.mdc.grok.path, fitChars(plain, cfg.mdc.grok.maxChars, await outsideBlock(cfg.mdc.grok.path)));
    written.push(cfg.mdc.grok.path);
  }
  log.info(`digest written (${sessions.length} sessions, ${globalPatterns.length} patterns) -> ${written.join(", ") || "(no target enabled)"}`);
  return written.join(", ");
}

const BLOCK_START = "<!-- memorcy:start (generated; do not edit between the markers) -->";
const BLOCK_END = "<!-- memorcy:end -->";

/** Put `content` between the memorcy markers in `file`, keeping everything outside them. */
async function ensureBlock(file: string, content: string): Promise<void> {
  const old = await fsp.readFile(file, "utf8").catch(() => "");
  const block = `${BLOCK_START}\n${content.trim()}\n${BLOCK_END}`;
  const s = old.indexOf(BLOCK_START);
  const e = old.indexOf(BLOCK_END);
  const next = s >= 0 && e > s
    ? old.slice(0, s) + block + old.slice(e + BLOCK_END.length)
    : `${old}${old && !old.endsWith("\n") ? "\n" : ""}${old ? "\n" : ""}${block}\n`;
  if (next !== old) await writeAtomic(file, next);
}

/** Characters of `file` outside the managed block. */
async function outsideBlock(file: string): Promise<number> {
  const old = await fsp.readFile(file, "utf8").catch(() => "");
  const s = old.indexOf(BLOCK_START);
  const e = old.indexOf(BLOCK_END);
  return s >= 0 && e > s ? old.length - (e + BLOCK_END.length - s) : old.length;
}

/** `text` cut at a line boundary to fit what is left of `max` after `used` characters and the markers. */
function fitChars(text: string, max: number, used: number): string {
  const room = max - used - BLOCK_START.length - BLOCK_END.length - 4;
  if (text.length <= room) return text;
  const cut = text.slice(0, Math.max(0, room)).replace(/\n[^\n]*$/, "");
  return `${cut}\n_(digest cut to fit; \`memorcy search\` has the rest)_`;
}

function patternLine(p: PatternHit): string {
  const text = (p.action ?? p.label).replace(/\s+/g, " ").trim();
  const score = Number(p.score ?? 0).toFixed(2);
  const extra = p.support ? `, ${p.support}` : "";
  return `- ${p.symbol ?? "→"} ${text}  [score ${score}${extra}]`;
}

/** "Ways of working" block: standing instructions, omitted when every line is muted. */
function renderPatterns(patterns: PatternHit[]): string[] {
  if (patterns.length === 0) return [];
  const day = new Date().toISOString().slice(0, 10);
  return [
    `## Ways of working  (inferred, ${day})`,
    "",
    "_Scores: <0.5 hint, ≥0.8 strong default. Mute a line with: memorcy profile mute <key>_",
    "",
    ...patterns.map(patternLine),
    "",
  ];
}

function render(
  sessions: DigestSession[],
  patterns: PatternHit[] = [],
  projectPatterns: Map<string, PatternHit[]> = new Map(),
  frontmatter = true,
): string {
  const generated = new Date().toISOString();
  const header = [
    ...(frontmatter
      ? [
        "---",
        "description: Auto-generated context memory of recent AI coding sessions. Managed by memorcy — do not edit by hand.",
        "alwaysApply: true",
        "---",
        "",
      ]
      : []),
    "# Context Memory",
    "",
    `_Auto-generated ${generated}. Recent work across your projects, so this session knows the history._`,
    "",
    ...renderPatterns(patterns),
  ];

  if (sessions.length === 0) {
    return [...header, "_No enriched sessions yet. Run a backfill and the daemon to populate this._", ""].join("\n");
  }

  const byProject = groupByProject(sessions);
  const lines: string[] = [...header];
  for (const [project, items] of byProject) {
    lines.push(`## ${project}`, "");
    for (const p of projectPatterns.get(project) ?? []) {
      lines.push(patternLine(p));
    }
    if ((projectPatterns.get(project) ?? []).length) lines.push("");
    for (const s of items) {
      const when = toDay(s.started_at);
      const title = (s.title ?? "session").replace(/\s+/g, " ").trim();
      const pin = s.pinned ? "★ " : "";
      lines.push(`- ${pin}**${title}**${when ? ` (${when})` : ""}`);
      const summary = clip((s.summary ?? "").replace(/\n+/g, " "), MAX_SUMMARY);
      if (summary && !sameText(summary, title)) lines.push(`  - ${summary}`);
      const files = normalizeFiles(s.files ?? []).slice(0, MAX_FILES);
      if (files.length) lines.push(`  - files: ${files.join(", ")}`);
      for (const d of dedupeDecisions(s.decisions ?? []).slice(0, MAX_DECISIONS)) {
        const tag = d.kind === "gotcha" ? "⚠ " : d.kind === "todo" ? "☐ " : "→ ";
        lines.push(`  - ${tag}${clip(d.text.replace(/\n+/g, " "), MAX_DECISION)}`);
      }
    }
    lines.push("");
  }
  lines.push(
    "_To search deeper history, use the memorcy MCP tools (`memory_search`, `session_resume`, `memory_get`) or the CLI: `memorcy search \"<topic>\"`._",
    "",
  );
  return lines.join("\n");
}

function groupByProject(sessions: DigestSession[]): Map<string, DigestSession[]> {
  const map = new Map<string, DigestSession[]>();
  for (const s of sessions) {
    const key = s.project ?? "(unscoped)";
    const arr = map.get(key) ?? [];
    arr.push(s);
    map.set(key, arr);
  }
  return map;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

/** True when the summary adds nothing over the (possibly truncated) title. */
function sameText(summary: string, title: string): boolean {
  return norm(summary) === norm(title);
}

/**
 * Sources often record both a bare basename and its full path for the same
 * file (e.g. "SKILL.md" and "/home/.../SKILL.md"). Keep the informative path
 * and drop the redundant bare basename; distinct paths sharing a basename
 * (src/x.py vs scripts/x.py) are preserved.
 */
function normalizeFiles(files: string[]): string[] {
  const uniq = [...new Set(files.filter(Boolean).map((f) => f.trim()))].sort(
    (a, b) => b.length - a.length, // paths (longer) before bare basenames
  );
  const covered = new Set<string>();
  const out: string[] = [];
  for (const f of uniq) {
    const base = f.split("/").pop() ?? f;
    if (f === base && covered.has(base)) continue;
    covered.add(base);
    out.push(f);
  }
  return out;
}

/** Stores return datetimes as a JS Date; normalize to YYYY-MM-DD. */
function toDay(value: unknown): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

async function writeAtomic(target: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, content, "utf8");
  await fsp.rename(tmp, target);
}

/** Remove the generated file (e.g. on uninstall). */
export async function removeMdc(cfg: Config): Promise<void> {
  if (fs.existsSync(cfg.mdc.path)) await fsp.rm(cfg.mdc.path);
  if (fs.existsSync(cfg.mdc.claude.path)) await fsp.rm(cfg.mdc.claude.path);
  for (const file of [cfg.mdc.claude.claudeMd, cfg.mdc.grok.path]) {
    const old = await fsp.readFile(file, "utf8").catch(() => "");
    const s = old.indexOf(BLOCK_START);
    const e = old.indexOf(BLOCK_END);
    if (s >= 0 && e > s) await writeAtomic(file, (old.slice(0, s) + old.slice(e + BLOCK_END.length)).replace(/\n{3,}/g, "\n\n").trim() + "\n");
  }
}
