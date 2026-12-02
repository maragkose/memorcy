/**
 * Centralized configuration, resolved from environment with sensible local defaults.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Load the repo `.env` into process.env once, without clobbering variables already
 * set (explicit environment wins). This makes every entrypoint — daemon, CLI, and
 * the MCP server spawned by an editor — see the same database config, instead
 * of only the ones started via run.sh. Mirrors run.sh's `set -a` .env loading.
 */
/**
 * The config file, in the order `run.sh` uses: `$MEM_CONFIG`, then a `.env` next to
 * package.json (a git checkout), then `$XDG_CONFIG_HOME/memorcy/memorcy.env`. An
 * installed package is read-only, so its config lives in the user's config dir.
 */
export function envFilePath(): string {
  if (process.env.MEM_CONFIG) return process.env.MEM_CONFIG;
  const checkout = fileURLToPath(new URL("../../.env", import.meta.url));
  if (fs.existsSync(checkout)) return checkout;
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "memorcy", "memorcy.env");
}

let envLoaded = false;
function loadEnvFile(): void {
  if (envLoaded) return;
  envLoaded = true;
  applyEnvFile("fill");
}

function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    // As in bash, which run.sh uses: a quoted value is taken whole, else ` #` starts a comment.
    const quoted = /^(['"])(.*)\1/.exec(value);
    out[key] = quoted ? quoted[2]! : value.replace(/(^|\s)#.*$/, "").trim();
  }
  return out;
}

function applyEnvFile(mode: "fill" | "overwrite"): void {
  let text = "";
  try {
    text = fs.readFileSync(envFilePath(), "utf8");
  } catch {
    return;
  }
  const kv = parseEnvText(text);
  for (const [key, value] of Object.entries(kv)) {
    if (mode === "fill" && process.env[key] !== undefined) continue;
    process.env[key] = value;
  }
}

/** `true`/`false` as set; unset means `auto`, which is the fallback (the tool is installed). */
function autoFlag(key: string, auto: boolean): boolean {
  const v = process.env[key];
  if (v === undefined || v === "" || v === "auto") return auto;
  return v !== "false";
}

function env(key: string, fallback = ""): string {
  const v = process.env[key];
  return v === undefined || v === "" ? fallback : v;
}

const home = os.homedir();

/** Where GUI apps keep their user data: `~/Library/Application Support` on macOS, `~/.config` elsewhere. */
export function appSupport(homeDir: string = home): string {
  return process.platform === "darwin" ? path.join(homeDir, "Library", "Application Support") : path.join(homeDir, ".config");
}

export type EnrichMode = "deterministic" | "ollama" | "openai" | "gemini";
export type EmbedMode = "none" | "ollama" | "transformers";

export interface Config {
  pg: { url: string };
  enrich: EnrichMode;
  embed: EmbedMode;
  /** Model vectors are stored under, their dimension, and inference threads for the local embedder. */
  embedding: { model: string; dim: number; threads: number };
  ollama: { url: string; model: string; embedModel: string };
  sources: {
    cursorHome: string; // ~/.cursor
    cursorConfig: string; // ~/.config/Cursor (Linux), ~/Library/Application Support/Cursor (macOS)
    claudeHome: string; // ~/.claude
    grokHome: string; // ~/.grok
    copilotHome: string; // ~/.copilot
    vscodeUser: string; // ~/.config/Code/User (Linux), ~/Library/Application Support/Code/User (macOS)
    homeDir: string;
  };
  /**
   * Cursor project-folder prefixes to skip on ingest and to remove with
   * `prune-sessions`. Default drops the empty-temp SDK chats (`tmp-cursor-chat-`).
   */
  cursor: {
    skipPrefixes: string[];
  };
  /** Rules-file injection: no-MCP fallback that any session reads automatically. */
  mdc: {
    enabled: boolean; // Cursor rule; on by default only when ~/.cursor exists
    path: string; // target .mdc (always-applied)
    /** Claude Code: a `memorcy.md` next to CLAUDE.md, imported with `@memorcy.md`. On when ~/.claude exists. */
    claude: { enabled: boolean; path: string; claudeMd: string };
    /** Grok CLI: a managed block in the global `AGENTS.md`, which Grok caps at 10,000 characters. On when ~/.grok exists. */
    grok: { enabled: boolean; path: string; maxChars: number };
    limit: number; // max sessions in the digest
    intervalMs: number; // daemon re-export cadence
  };
  /** Daemon-driven incremental ingest: keeps memory fresh with no manual backfill. */
  ingest: {
    watch: boolean; // poll sources for new/changed sessions
    intervalMs: number; // poll cadence
    resultBytes: number; // cap on stored tool-result text; 0 = no cap
    optimizeIntervalMs: number; // how often the daemon rebuilds the full-text indexes; 0 = never
    sources: string[]; // session adapters to run
  };
  /**
   * Deliberate note vaults (Layer 1: structure, decisions, wikilinks).
   * Default `~/Notes`. Add more dirs with `:` e.g. `~/Notes:~/Documents`.
   */
  notes: {
    enabled: boolean;
    roots: string[];
    exts: string[];
    maxBytes: number;
    ignoreDirs: string[];
    infer: boolean;
    wikilinks: boolean;
    mentions: boolean;
  };
  /**
   * Home-wide file index for search (no Layer-1 inference). Default `$HOME`.
   * Walks on a slower cadence within the daemon's serial maintenance queue.
   */
  files: {
    enabled: boolean;
    roots: string[];
    exts: string[];
    maxBytes: number;
    ignoreDirs: string[];
    intervalMs: number;
  };
  /** Ways-of-working inference (Layer 2): patterns/preferences with provenance. */
  patterns: {
    enabled: boolean;
    intervalMs: number; // recompute cadence
    halflifeDays: number; // recency decay half-life for evidence weighting
    minScore: number; // prune patterns below this confidence
    inDigest: boolean; // include the "Ways of working" digest block
    digestLimit: number; // max lines in that block
    projectLimit: number; // max pattern lines under each digest project heading
    minProjectSessions: number; // skip per-project extractors below this
    commands: boolean;
    libs: boolean;
    layout: boolean;
    cmdsFromProse: boolean; // fallback: mine `$ ` / fenced bash from prompts
    libsExtra: string[]; // extra catalog tokens, comma-separated
    tools: boolean; // failing commands and tools become gotchas; LLM summaries see failed calls
  };
  /** Git indexing: commits/branches from local repos, linked to files/projects. */
  git: {
    enabled: boolean;
    roots: string[]; // explicit repo dirs; empty => auto-discover under $HOME
    scanDepth: number; // auto-discovery depth below $HOME (0 disables the scan)
    lookbackDays: number; // only ingest commits newer than this
    maxCommits: number; // hard cap per repo (newest first)
  };
  /** My Backlog: which plan/spec/RFC files count, and how recent a session edit marks one active. */
  backlog: {
    skip: string[]; // lowercase path fragments, e.g. `/archive/`
    activeDays: number;
  };
  /** Raw session archive: compressed, deduplicated snapshots of the tools' own files. */
  archive: {
    enabled: boolean;
    dir: string;
    intervalMs: number;
    level: number; // zstd level
    jobs: number; // chunks compressed in parallel
    sources: string[]; // source ids; empty means all
    exclude: string[]; // path fragments to skip
  };
  dataDir: string;
}

function expandHome(p: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

/** Split a ":"-separated path list, trimming blanks and expanding `~`. */
function pathList(value: string): string[] {
  return value.split(":").map((s) => s.trim()).filter(Boolean).map(expandHome);
}
function csv(value: string): string[] {
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}

const DEFAULT_EXTS = ".md,.markdown,.txt,.org,.rst,.pdf";
const DEFAULT_IGNORE =
  "node_modules,.git,.cache,.local,.config,.ssh,.gnupg,.npm,.cargo,.rustup,.venv,venv,__pycache__,dist,build,.next,target,.Trash,snap,Library,Applications,.docker,.orbstack,.colima,.lima,.gradle,.m2,.bun,.deno,.pyenv,.rbenv,.nvm,.volta,.pnpm-store,.yarn,.grok,Movies,Music,Pictures";

function extsOf(value: string): string[] {
  return csv(value).map((e) => (e.startsWith(".") ? e : `.${e}`).toLowerCase());
}

export function loadConfig(): Config {
  loadEnvFile();
  const dataDir = env("MEM_DATA_DIR", path.join(home, ".local", "share", "memorcy"));
  const embed = env("MEM_EMBED", "transformers") as EmbedMode;
  const claudeHome = env("MEM_CLAUDE_HOME", path.join(home, ".claude"));
  const grokHome = env("MEM_GROK_HOME", path.join(home, ".grok"));
  const ollamaEmbedModel = env("MEM_OLLAMA_EMBED_MODEL", "nomic-embed-text");
  return {
    // Unix socket only; 5442 keeps clear of the system cluster and graphdb on 5432.
    // Same socket directory and port run.sh gives the cluster it manages.
    pg: { url: env("MEM_PG_URL", `postgresql:///memorcy?host=${encodeURIComponent(path.join(dataDir, "pg", "run"))}&port=${env("MEM_PG_PORT", "5442")}`) },
    enrich: env("MEM_ENRICH", "deterministic") as EnrichMode,
    embed,
    embedding: {
      model: embed === "ollama" ? ollamaEmbedModel : env("MEM_EMBED_MODEL", "Xenova/bge-small-en-v1.5"),
      dim: Number(env("MEM_EMBED_DIM", embed === "ollama" ? "768" : "384")),
      threads: Number(env("MEM_EMBED_THREADS", "1")),
    },
    ollama: {
      url: env("MEM_OLLAMA_URL", "http://127.0.0.1:11434"),
      model: env("MEM_OLLAMA_MODEL", "llama3.1"),
      embedModel: ollamaEmbedModel,
    },
    sources: {
      cursorHome: env("MEM_CURSOR_HOME", path.join(home, ".cursor")),
      cursorConfig: path.join(appSupport(), "Cursor"),
      claudeHome: env("MEM_CLAUDE_HOME", path.join(home, ".claude")),
      grokHome: env("MEM_GROK_HOME", path.join(home, ".grok")),
      copilotHome: env("MEM_COPILOT_HOME", path.join(home, ".copilot")),
      vscodeUser: env("MEM_VSCODE_USER_DIR", path.join(appSupport(), "Code", "User")),
      homeDir: home,
    },
    cursor: {
      skipPrefixes: skipPrefixesFromEnv(),
    },
    mdc: {
      enabled: autoFlag("MEM_MDC", fs.existsSync(env("MEM_CURSOR_HOME", path.join(home, ".cursor")))),
      path: env("MEM_MDC_PATH", path.join(env("MEM_CURSOR_HOME", path.join(home, ".cursor")), "rules", "memorcy.mdc")),
      claude: {
        enabled: autoFlag("MEM_MDC_CLAUDE", fs.existsSync(claudeHome)),
        path: env("MEM_MDC_CLAUDE_PATH", path.join(claudeHome, "memorcy.md")),
        claudeMd: path.join(claudeHome, "CLAUDE.md"),
      },
      grok: {
        enabled: autoFlag("MEM_MDC_GROK", fs.existsSync(grokHome)),
        path: env("MEM_MDC_GROK_PATH", path.join(grokHome, "AGENTS.md")),
        maxChars: Number(env("MEM_MDC_GROK_MAX_CHARS", "9000")),
      },
      limit: Number(env("MEM_MDC_LIMIT", "12")),
      intervalMs: Number(env("MEM_MDC_INTERVAL_MS", "3600000")), // 1 h
    },
    ingest: {
      watch: env("MEM_INGEST_WATCH", "true") !== "false",
      intervalMs: Number(env("MEM_INGEST_INTERVAL_MS", "3600000")), // 1 h
      resultBytes: Number(env("MEM_RICH_RESULT_BYTES", "8192")),
      optimizeIntervalMs: Number(env("MEM_OPTIMIZE_INTERVAL_MS", "86400000")), // 24 h
      sources: parseIngestSources(env("MEM_INGEST_SOURCES", "")),
    },
    notes: {
      enabled: env("MEM_NOTES", "true") !== "false",
      roots: pathList(env("MEM_NOTES_ROOTS", path.join(home, "Notes"))),
      exts: extsOf(env("MEM_NOTES_EXTS", DEFAULT_EXTS)),
      maxBytes: Number(env("MEM_NOTES_MAX_BYTES", "1000000")),
      ignoreDirs: csv(env("MEM_NOTES_IGNORE", DEFAULT_IGNORE)),
      infer: env("MEM_NOTES_INFER", "true") !== "false",
      wikilinks: env("MEM_NOTES_WIKILINKS", "true") !== "false",
      mentions: env("MEM_NOTES_MENTIONS", "true") !== "false",
    },
    files: {
      enabled: env("MEM_FILES", "true") !== "false",
      roots: pathList(env("MEM_FILES_ROOTS", home)),
      exts: extsOf(env("MEM_FILES_EXTS", env("MEM_NOTES_EXTS", DEFAULT_EXTS))),
      maxBytes: Number(env("MEM_FILES_MAX_BYTES", env("MEM_NOTES_MAX_BYTES", "1000000"))),
      ignoreDirs: csv(env("MEM_FILES_IGNORE", env("MEM_NOTES_IGNORE", DEFAULT_IGNORE))),
      intervalMs: Number(env("MEM_FILES_INTERVAL_MS", "1200000")), // 20 min
    },
    patterns: {
      enabled: env("MEM_PATTERNS", "true") !== "false",
      intervalMs: Number(env("MEM_PATTERNS_INTERVAL_MS", "3600000")), // 1 h
      halflifeDays: Number(env("MEM_PATTERNS_HALFLIFE_DAYS", "90")),
      minScore: Number(env("MEM_PATTERNS_MIN_SCORE", "0.3")),
      inDigest: env("MEM_PATTERNS_IN_DIGEST", "true") !== "false",
      digestLimit: Number(env("MEM_PATTERNS_DIGEST_LIMIT", "5")),
      projectLimit: Number(env("MEM_PATTERNS_PROJECT_LIMIT", "3")),
      minProjectSessions: Number(env("MEM_PATTERNS_MIN_PROJECT_SESSIONS", "5")),
      commands: env("MEM_PATTERNS_COMMANDS", "true") !== "false",
      libs: env("MEM_PATTERNS_LIBS", "true") !== "false",
      layout: env("MEM_PATTERNS_LAYOUT", "true") !== "false",
      cmdsFromProse: env("MEM_PATTERNS_CMDS_FROM_PROSE", "false") === "true",
      libsExtra: csv(env("MEM_PATTERNS_LIBS_EXTRA", "")),
      tools: env("MEM_PATTERNS_TOOLS", "false") === "true",
    },
    git: {
      enabled: env("MEM_GIT", "true") !== "false",
      roots: pathList(env("MEM_GIT_ROOTS", "")),
      scanDepth: Number(env("MEM_GIT_SCAN_DEPTH", "3")),
      lookbackDays: Number(env("MEM_GIT_LOOKBACK_DAYS", "180")),
      maxCommits: Number(env("MEM_GIT_MAX_COMMITS", "500")),
    },
    backlog: {
      skip: backlogSkipFromEnv(),
      activeDays: Number(env("MEM_BACKLOG_ACTIVE_DAYS", "7")),
    },
    archive: {
      enabled: env("MEM_ARCHIVE", "true") !== "false",
      dir: expandHome(env("MEM_ARCHIVE_DIR", path.join(dataDir, "archive"))),
      intervalMs: Number(env("MEM_ARCHIVE_INTERVAL_MS", "3600000")), // 1 h
      level: Number(env("MEM_ARCHIVE_LEVEL", "9")),
      jobs: Number(env("MEM_ARCHIVE_JOBS", String(Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2)))))),
      sources: csv(env("MEM_ARCHIVE_SOURCES", "")),
      exclude: csv(env("MEM_ARCHIVE_EXCLUDE", "")),
    },
    dataDir,
  };
}

/** Whether any digest target (Cursor rule, Claude Code, Grok) is on. */
export function digestEnabled(cfg: Config): boolean {
  return cfg.mdc.enabled || cfg.mdc.claude.enabled || cfg.mdc.grok.enabled;
}

/** Keys the web UI may read and write. Secrets and DB credentials stay out. */
const INGEST_ENV_KEYS = [
  "MEM_NOTES",
  "MEM_NOTES_ROOTS",
  "MEM_NOTES_EXTS",
  "MEM_NOTES_MAX_BYTES",
  "MEM_NOTES_INFER",
  "MEM_NOTES_WIKILINKS",
  "MEM_NOTES_MENTIONS",
  "MEM_FILES",
  "MEM_FILES_ROOTS",
  "MEM_FILES_EXTS",
  "MEM_FILES_MAX_BYTES",
  "MEM_FILES_INTERVAL_MS",
  "MEM_INGEST_INTERVAL_MS",
  "MEM_MDC_INTERVAL_MS",
  "MEM_CURSOR_SKIP_PREFIXES",
  "MEM_BACKLOG_SKIP",
  "MEM_INGEST_SOURCES",
] as const;

/** Generated output, reviews, archives, snapshot copies, and skill docs are not work items. */
export const DEFAULT_BACKLOG_SKIP = ["/archive/", "/reviews/", "-findings.md", "_output/", "/skill.md"];

/** Path fragments, one per line or comma. Lowercased. Shorter than 3 characters is rejected in strict mode. */
export function parseBacklogSkip(raw: string, opts?: { strict?: boolean }): string[] {
  const out: string[] = [];
  for (const item of raw.split(/[\n,]+/)) {
    const frag = item.trim().toLowerCase();
    if (!frag) continue;
    if (frag.length < 3) {
      if (opts?.strict) throw new Error(`skip pattern must be at least 3 characters: ${frag}`);
      continue;
    }
    if (!out.includes(frag)) out.push(frag);
  }
  return out;
}

function backlogSkipFromEnv(): string[] {
  const v = process.env.MEM_BACKLOG_SKIP;
  if (v === undefined) return [...DEFAULT_BACKLOG_SKIP];
  return parseBacklogSkip(v);
}

/** Empty-temp Cursor SDK chats (`tempfile` prefix `cursor-chat-`). */
export const DEFAULT_SKIP_PREFIXES = ["tmp-cursor-chat-"];

/**
 * Project slugs (or raw folder names) to skip. Blank input is an empty list.
 * A prefix shorter than 3 characters is rejected in strict mode and dropped otherwise.
 */
/** Lowercase a prefix and keep a trailing hyphen, so `tmp-cursor-chat-` stays a boundary. */
function normalizePrefix(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "");
}

/** Session adapter ids, in the order the daemon runs them. */
export const SESSION_ADAPTERS = ["cursor", "copilot", "vscode-copilot", "claude", "grok"] as const;

/** `MEM_INGEST_SOURCES`: empty means every adapter, `none` means no adapter. */
export function parseIngestSources(raw: string): string[] {
  const ids = csv(raw);
  if (ids.length === 0) return [...SESSION_ADAPTERS];
  if (ids.length === 1 && ids[0] === "none") return [];
  const known: readonly string[] = SESSION_ADAPTERS;
  const unknown = ids.filter((id) => !known.includes(id));
  if (unknown.length) throw new Error(`unknown MEM_INGEST_SOURCES id: ${unknown.join(", ")} (known: ${known.join(", ")})`);
  return known.filter((id) => ids.includes(id));
}

export function parseSkipPrefixes(raw: string, opts?: { strict?: boolean }): string[] {
  const out: string[] = [];
  for (const item of raw.split(/[\n,]+/)) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const prefix = normalizePrefix(trimmed);
    if (prefix.length < 3) {
      if (opts?.strict) throw new Error(`prefix must be at least 3 characters: ${trimmed}`);
      continue;
    }
    if (!out.includes(prefix)) out.push(prefix);
  }
  return out;
}

function normalizeSkipPrefixes(raw: unknown, fallback: string[]): string[] {
  if (raw === undefined) return fallback;
  const text = Array.isArray(raw) ? raw.map((x) => String(x)).join("\n") : String(raw);
  return parseSkipPrefixes(text, { strict: true });
}

function skipPrefixesFromEnv(): string[] {
  const v = process.env.MEM_CURSOR_SKIP_PREFIXES;
  if (v === undefined) return [...DEFAULT_SKIP_PREFIXES];
  return parseSkipPrefixes(v);
}

/** True when a Cursor project folder name matches a configured skip prefix. */
export function projectSkipped(name: string, prefixes: string[]): boolean {
  const raw = name.trim().toLowerCase();
  if (!raw) return false;
  return prefixes.some((p) => p.length >= 3 && raw.startsWith(p));
}

export interface IngestSettings {
  notes: {
    enabled: boolean;
    roots: string[];
    exts: string[];
    maxBytes: number;
    infer: boolean;
    wikilinks: boolean;
    mentions: boolean;
  };
  files: {
    enabled: boolean;
    roots: string[];
    exts: string[];
    maxBytes: number;
    intervalMs: number;
  };
  cursor: {
    skipPrefixes: string[];
  };
  backlog: {
    skip: string[];
  };
  sessions: {
    sources: string[];
    intervalMs: number;
  };
  digest: {
    intervalMs: number;
  };
}

/** Re-read notes/files keys from `.env` so a UI save is visible to the daemon. */
export function reloadConfig(): Config {
  if (!envLoaded) loadEnvFile();
  let text = "";
  try {
    text = fs.readFileSync(envFilePath(), "utf8");
  } catch {
    return loadConfig();
  }
  const kv = parseEnvText(text);
  for (const key of INGEST_ENV_KEYS) {
    if (key in kv) process.env[key] = kv[key];
    else delete process.env[key];
  }
  return loadConfig();
}

export function ingestSettings(cfg: Config = loadConfig()): IngestSettings {
  return {
    notes: {
      enabled: cfg.notes.enabled,
      roots: cfg.notes.roots,
      exts: cfg.notes.exts,
      maxBytes: cfg.notes.maxBytes,
      infer: cfg.notes.infer,
      wikilinks: cfg.notes.wikilinks,
      mentions: cfg.notes.mentions,
    },
    files: {
      enabled: cfg.files.enabled,
      roots: cfg.files.roots,
      exts: cfg.files.exts,
      maxBytes: cfg.files.maxBytes,
      intervalMs: cfg.files.intervalMs,
    },
    cursor: {
      skipPrefixes: cfg.cursor.skipPrefixes,
    },
    backlog: {
      skip: cfg.backlog.skip,
    },
    sessions: {
      sources: cfg.ingest.sources,
      intervalMs: cfg.ingest.intervalMs,
    },
    digest: {
      intervalMs: cfg.mdc.intervalMs,
    },
  };
}

export interface IngestSettingsPatch {
  notes?: Partial<IngestSettings["notes"]>;
  files?: Partial<IngestSettings["files"]>;
  cursor?: Partial<IngestSettings["cursor"]>;
  backlog?: Partial<IngestSettings["backlog"]>;
  sessions?: Partial<IngestSettings["sessions"]>;
  digest?: Partial<IngestSettings["digest"]>;
}

function flag(v: boolean): string {
  return v ? "true" : "false";
}

function normalizeRoots(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return fallback;
  const roots = raw.map((p) => expandHome(String(p).trim())).filter(Boolean);
  return roots.length > 0 ? roots : fallback;
}

function normalizeExts(raw: unknown, fallback: string[]): string[] {
  if (raw === undefined) return fallback;
  const list = Array.isArray(raw)
    ? raw.map((e) => String(e))
    : String(raw).split(",");
  const exts = list.map((e) => (e.trim().startsWith(".") ? e.trim() : `.${e.trim()}`).toLowerCase()).filter((e) => e.length > 1);
  return exts.length > 0 ? exts : fallback;
}

/** Persist notes/files settings to `.env` and apply them in this process. */
export function saveIngestSettings(patch: IngestSettingsPatch): IngestSettings {
  const cur = ingestSettings(reloadConfig());
  const next: IngestSettings = {
    notes: {
      enabled: patch.notes?.enabled ?? cur.notes.enabled,
      roots: normalizeRoots(patch.notes?.roots, cur.notes.roots),
      exts: normalizeExts(patch.notes?.exts, cur.notes.exts),
      maxBytes: Number(patch.notes?.maxBytes ?? cur.notes.maxBytes),
      infer: patch.notes?.infer ?? cur.notes.infer,
      wikilinks: patch.notes?.wikilinks ?? cur.notes.wikilinks,
      mentions: patch.notes?.mentions ?? cur.notes.mentions,
    },
    files: {
      enabled: patch.files?.enabled ?? cur.files.enabled,
      roots: normalizeRoots(patch.files?.roots, cur.files.roots),
      exts: normalizeExts(patch.files?.exts, cur.files.exts),
      maxBytes: Number(patch.files?.maxBytes ?? cur.files.maxBytes),
      intervalMs: Number(patch.files?.intervalMs ?? cur.files.intervalMs),
    },
    cursor: {
      skipPrefixes: normalizeSkipPrefixes(patch.cursor?.skipPrefixes, cur.cursor.skipPrefixes),
    },
    backlog: {
      skip: patch.backlog?.skip === undefined
        ? cur.backlog.skip
        : parseBacklogSkip(
          Array.isArray(patch.backlog.skip) ? patch.backlog.skip.map(String).join("\n") : String(patch.backlog.skip),
          { strict: true },
        ),
    },
    sessions: {
      sources: patch.sessions?.sources === undefined
        ? cur.sessions.sources
        : parseIngestSources(patch.sessions.sources.length ? patch.sessions.sources.map(String).join(",") : "none"),
      intervalMs: Number(patch.sessions?.intervalMs ?? cur.sessions.intervalMs),
    },
    digest: {
      intervalMs: Number(patch.digest?.intervalMs ?? cur.digest.intervalMs),
    },
  };
  if (!Number.isFinite(next.notes.maxBytes) || next.notes.maxBytes < 1) {
    throw new Error("notes maxBytes must be a positive number");
  }
  if (!Number.isFinite(next.files.maxBytes) || next.files.maxBytes < 1) {
    throw new Error("files maxBytes must be a positive number");
  }
  if (!Number.isFinite(next.files.intervalMs) || next.files.intervalMs < 60_000) {
    throw new Error("files interval must be at least 60 seconds");
  }
  if (!Number.isFinite(next.sessions.intervalMs) || next.sessions.intervalMs < 60_000) {
    throw new Error("sync interval must be at least 60 seconds");
  }
  if (!Number.isFinite(next.digest.intervalMs) || next.digest.intervalMs < 60_000) {
    throw new Error("digest interval must be at least 60 seconds");
  }
  const updates: Record<string, string> = {
    MEM_NOTES: flag(next.notes.enabled),
    MEM_NOTES_ROOTS: next.notes.roots.join(":"),
    MEM_NOTES_EXTS: next.notes.exts.join(","),
    MEM_NOTES_MAX_BYTES: String(Math.floor(next.notes.maxBytes)),
    MEM_NOTES_INFER: flag(next.notes.infer),
    MEM_NOTES_WIKILINKS: flag(next.notes.wikilinks),
    MEM_NOTES_MENTIONS: flag(next.notes.mentions),
    MEM_FILES: flag(next.files.enabled),
    MEM_FILES_ROOTS: next.files.roots.join(":"),
    MEM_FILES_EXTS: next.files.exts.join(","),
    MEM_FILES_MAX_BYTES: String(Math.floor(next.files.maxBytes)),
    MEM_FILES_INTERVAL_MS: String(Math.floor(next.files.intervalMs)),
    MEM_INGEST_INTERVAL_MS: String(Math.floor(next.sessions.intervalMs)),
    MEM_MDC_INTERVAL_MS: String(Math.floor(next.digest.intervalMs)),
    MEM_CURSOR_SKIP_PREFIXES: next.cursor.skipPrefixes.join(","),
    MEM_BACKLOG_SKIP: next.backlog.skip.join(","),
    MEM_INGEST_SOURCES: next.sessions.sources.length === SESSION_ADAPTERS.length
      ? ""
      : next.sessions.sources.join(",") || "none",
  };
  patchEnvFile(updates);
  for (const [k, v] of Object.entries(updates)) process.env[k] = v;
  return ingestSettings(loadConfig());
}

function patchEnvFile(updates: Record<string, string>): void {
  const file = envFilePath();
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  if (text && !text.endsWith("\n")) text += "\n";
  const seen = new Set<string>();
  const lines = text ? text.split("\n") : [];
  // split("\n") on a trailing newline yields a final empty line; keep it.
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      out.push(line);
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq < 1) {
      out.push(line);
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    if (key in updates) {
      out.push(`${key}=${updates[key]}`);
      seen.add(key);
    } else {
      out.push(line);
    }
  }
  const missing = Object.keys(updates).filter((k) => !seen.has(k));
  if (missing.length > 0) {
    if (out.length && out[out.length - 1] !== "") out.push("");
    out.push("# notes / files (written by the web UI)");
    for (const k of missing) out.push(`${k}=${updates[k]}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out.join("\n").replace(/(\n)*$/, "\n"));
}
