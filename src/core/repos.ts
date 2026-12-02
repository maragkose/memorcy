/**
 * Topic key for a Cursor project slug. Copied from the web client so the
 * server, the daemon, and the UI agree on `acme-db` vs `home-me-acme-db`.
 * Keep LOCATION and KNOWN_REPOS in step with web/src/lib/repos.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOCATION = new Set(["ai", "dev", "scm", "demo", "experimental"]);
// Container folders two levels deep, such as `dev-work` for `~/dev/work/<repo>`.
const NESTED_LOCATION: string[] = [];
const KNOWN_REPOS = ["ai-toolbox"];

export function canonicalRepo(slug?: string): string {
  if (!slug) return "unscoped";
  const home = `${slugForPath(os.homedir())}-`;
  let s = slug.startsWith(home) ? slug.slice(home.length) : slug.replace(/^home-[^-]+-/, "");
  const known = KNOWN_REPOS.find((name) => s === name || s.endsWith(`-${name}`));
  if (known) return known;
  // `dev-ai-graphdb` is two location folders deep.
  for (;;) {
    const nested = NESTED_LOCATION.find((loc) => s.startsWith(`${loc}-`) && s.length > loc.length + 1);
    if (nested) {
      s = s.slice(nested.length + 1);
      continue;
    }
    const dash = s.indexOf("-");
    if (dash <= 0) break;
    const head = s.slice(0, dash);
    const rest = s.slice(dash + 1);
    if (!LOCATION.has(head) || /^\d+$/.test(rest)) break;
    s = rest;
  }
  return s || "unscoped";
}

/**
 * Cursor's project folder name for a path: every run of other characters becomes
 * one dash. Session adapters use it so one repo gets one project across tools.
 */
export function projectSlug(dir: string): string {
  return dir.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function fileUrlPath(uri: string): string {
  try {
    return uri.startsWith("file:") ? decodeURIComponent(new URL(uri).pathname) : uri;
  } catch {
    return uri;
  }
}

/** Same slug rule Cursor uses for a workspace folder: `/home/x/dev/a` -> `home-x-dev-a`. */
export function slugForPath(dir: string): string {
  return dir.split(path.sep).filter(Boolean).join("-").replace(/[^A-Za-z0-9-]+/g, "-");
}

const gitRoots = new Map<string, string | null>();

/** Nearest ancestor holding `.git`, or null. Cached per directory. */
export function gitRootFor(filePath: string): string | null {
  const start = path.dirname(path.resolve(filePath));
  const visited: string[] = [];
  let dir = start;
  let found: string | null = null;
  for (;;) {
    const cached = gitRoots.get(dir);
    if (cached !== undefined) {
      found = cached;
      break;
    }
    visited.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) {
      found = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const v of visited) gitRoots.set(v, found);
  return found;
}

export function clearGitRootCache(): void {
  gitRoots.clear();
}
