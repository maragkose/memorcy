// Repo canonicalization + graph-layout builders for the GraphView layout menu.
//
// The API returns path-derived project *slugs* (e.g. "home-me-ai-ai-toolbox"
// = /home/me/ai/ai-toolbox). Multiple slugs map to the same git repo, which
// fragments the graph. `canonicalRepo` collapses slug variants to a single repo
// identity; the builders reshape the base graph for each selectable layout.
//
// See doc/GRAPH-LAYOUTS.md for the design rationale and tradeoffs.

import type { GraphData } from "../api.ts";

export type LayoutMode = "original" | "repos" | "hub" | "constellation";

/** A force-graph node. `type: "project"` doubles as the repo-hub type so the
 *  existing color/label logic (project labels always shown) applies unchanged. */
export interface DNode {
  id: string;
  type: "session" | "file" | "project";
  label: string;
  project?: string; // canonical repo -> drives color
  ts?: string;
  status?: string;
  val: number;
  x?: number;
  y?: number;
  z?: number;
  fx?: number; // pinned position (deterministic layouts)
  fy?: number;
  fz?: number;
}
export interface DLink {
  source: string;
  target: string;
  kind: "touched" | "about" | "shared";
  weight?: number; // shared-file overlap (constellation edge width)
}
export interface DGraph {
  nodes: DNode[];
  links: DLink[];
}

// Container directories under ~ that are locations, not repos.
const LOCATION = new Set(["ai", "dev", "scm", "demo", "experimental"]);
// Container folders two levels deep, such as ["dev", "work"] for ~/dev/work/<repo>.
const NESTED_LOCATION: string[][] = [];
// Repo names that themselves begin with a location token and must NOT be split
// by the generic rule below. Extend this when a real repo collides with a prefix.
const KNOWN_REPOS = ["ai-toolbox"].sort((a, b) => b.length - a.length);

/** Collapse a workspace slug to a repo identity. Best-effort: path separators are
 *  lost in the slug, so this uses a small location-prefix rule + known-repo list.
 *  Documented tradeoffs in doc/GRAPH-LAYOUTS.md. */
export function canonicalRepo(slug?: string): string {
  if (!slug) return "unscoped";
  let s = slug.toLowerCase().replace(/^home-[^-]+-?/, "");
  if (!s) return "home";
  for (const r of KNOWN_REPOS) if (s === r || s.endsWith("-" + r)) return r;
  let parts = s.split("-");
  // Strip every leading location folder (dev-ai-graphdb -> graphdb), but keep
  // the prefix if stripping would leave only a bare number (e.g. demo-26518).
  for (;;) {
    const nested = NESTED_LOCATION.find((loc) => parts.length > loc.length && loc.every((p, i) => parts[i] === p));
    if (nested) {
      parts = parts.slice(nested.length);
      continue;
    }
    if (parts.length <= 1 || !LOCATION.has(parts[0])) break;
    const rest = parts.slice(1);
    if (rest.length === 1 && /^\d+$/.test(rest[0])) break;
    parts = rest;
  }
  return parts.join("-");
}

interface BaseIndex {
  sessionRepo: Map<string, string>; // session id -> canonical repo
  sessionFiles: Map<string, Set<string>>; // session id -> file ids
  sessionNode: Map<string, DNode>;
  fileNode: Map<string, DNode>;
  repos: Map<string, { sessions: string[]; files: Set<string> }>;
}

function indexBase(data: GraphData): BaseIndex {
  const sessionRepo = new Map<string, string>();
  const sessionFiles = new Map<string, Set<string>>();
  const sessionNode = new Map<string, DNode>();
  const fileNode = new Map<string, DNode>();
  for (const n of data.nodes) {
    if (n.type === "session") {
      sessionNode.set(n.id, { ...n });
      sessionRepo.set(n.id, canonicalRepo(n.project));
    } else if (n.type === "file") {
      fileNode.set(n.id, { ...n });
    }
  }
  for (const l of data.links) {
    if (l.kind === "touched") {
      const src = l.source as string;
      if (!sessionFiles.has(src)) sessionFiles.set(src, new Set());
      sessionFiles.get(src)!.add(l.target as string);
    }
  }
  const repos = new Map<string, { sessions: string[]; files: Set<string> }>();
  for (const [sid, repo] of sessionRepo) {
    if (!repos.has(repo)) repos.set(repo, { sessions: [], files: new Set() });
    const bucket = repos.get(repo)!;
    bucket.sessions.push(sid);
    for (const f of sessionFiles.get(sid) ?? []) bucket.files.add(f);
  }
  return { sessionRepo, sessionFiles, sessionNode, fileNode, repos };
}

const repoHubVal = (n: number) => 5 + Math.sqrt(n) * 3;

/** Original: sessions + files + project(slug) nodes, force-simulated (unchanged). */
export function buildOriginal(data: GraphData, showFiles: boolean): DGraph {
  const nodes = data.nodes.filter((n) => (showFiles ? true : n.type !== "file")).map((n) => ({ ...n }));
  const keep = new Set(nodes.map((n) => n.id));
  const links = data.links
    .filter((l) => keep.has(l.source as string) && keep.has(l.target as string))
    .map((l) => ({ ...l }));
  return { nodes, links };
}

/** Repos: slug project nodes replaced by canonical repo hubs; force-simulated. */
export function buildRepos(data: GraphData, showFiles: boolean): DGraph {
  const idx = indexBase(data);
  const nodes: DNode[] = [];
  const links: DLink[] = [];
  for (const [repo, v] of idx.repos) {
    nodes.push({ id: `repo:${repo}`, type: "project", project: repo, label: repo, val: repoHubVal(v.sessions.length) });
  }
  for (const [sid, repo] of idx.sessionRepo) {
    const s = idx.sessionNode.get(sid)!;
    nodes.push({ ...s, project: repo });
    links.push({ source: sid, target: `repo:${repo}`, kind: "about" });
    if (showFiles) {
      for (const fid of idx.sessionFiles.get(sid) ?? []) links.push({ source: sid, target: fid, kind: "touched" });
    }
  }
  if (showFiles) for (const f of idx.fileNode.values()) nodes.push({ ...f });
  return { nodes, links };
}

/** Interleave a size-sorted list so large items land opposite each other on a ring. */
function balanced<T>(sorted: T[]): T[] {
  const out: T[] = [];
  let lo = 0, hi = sorted.length - 1, front = true;
  while (lo <= hi) {
    out.push(front ? sorted[lo++] : sorted[hi--]);
    front = !front;
  }
  return out;
}

/** Hub-and-spoke: repos pinned on a ring, sessions orbiting, files as leaves. */
export function buildHub(data: GraphData, showFiles: boolean): DGraph {
  const idx = indexBase(data);
  const list = [...idx.repos.entries()]
    .map(([repo, v]) => ({ repo, n: v.sessions.length, sessions: v.sessions }))
    .sort((a, b) => b.n - a.n);
  const N = list.length || 1;
  const hubR = (n: number) => 6 + Math.sqrt(n) * 3;
  const orbitR = (n: number) => hubR(n) + 20 + n * 1.3;
  const maxOrbit = Math.max(...list.map((r) => orbitR(r.n)), 60);
  // Ring radius so neighbouring hubs' orbits don't collide.
  const R = Math.max(320, (maxOrbit / Math.sin(Math.PI / N)) * 1.12);

  const nodes: DNode[] = [];
  const links: DLink[] = [];
  balanced(list).forEach((repo, i) => {
    const a = (i / N) * 2 * Math.PI - Math.PI / 2;
    const rx = R * Math.cos(a), ry = R * Math.sin(a);
    nodes.push({ id: `repo:${repo.repo}`, type: "project", project: repo.repo, label: repo.repo, val: repoHubVal(repo.n), x: rx, y: ry, z: 0, fx: rx, fy: ry, fz: 0 });
    const orbit = orbitR(repo.n);
    const sN = repo.sessions.length || 1;
    repo.sessions.forEach((sid, j) => {
      const sa = (j / sN) * 2 * Math.PI;
      const sx = rx + orbit * Math.cos(sa), sy = ry + orbit * Math.sin(sa);
      const s = idx.sessionNode.get(sid)!;
      nodes.push({ ...s, project: repo.repo, x: sx, y: sy, z: 0, fx: sx, fy: sy, fz: 0 });
      links.push({ source: `repo:${repo.repo}`, target: sid, kind: "about" });
      if (showFiles) {
        const files = [...(idx.sessionFiles.get(sid) ?? [])].slice(0, 1);
        files.forEach((fid) => {
          const fx = rx + (orbit + 11) * Math.cos(sa), fy = ry + (orbit + 11) * Math.sin(sa);
          const f = idx.fileNode.get(fid);
          nodes.push({ id: fid, type: "file", label: f?.label ?? fid, val: 1, x: fx, y: fy, z: 0, fx, fy, fz: 0 });
          links.push({ source: sid, target: fid, kind: "touched" });
        });
      }
    });
  });
  return { nodes, links };
}

/** Constellation: repos on a circle; edges = shared-file overlap (width = count). */
export function buildConstellation(data: GraphData): DGraph {
  const idx = indexBase(data);
  const list = [...idx.repos.entries()]
    .map(([repo, v]) => ({ repo, n: v.sessions.length }))
    .sort((a, b) => b.n - a.n);
  const N = list.length || 1;
  const R = Math.max(300, N * 26);

  // file -> repos that touched it, then pairwise overlap counts.
  const fileRepos = new Map<string, Set<string>>();
  for (const [sid, repo] of idx.sessionRepo) {
    for (const fid of idx.sessionFiles.get(sid) ?? []) {
      if (!fileRepos.has(fid)) fileRepos.set(fid, new Set());
      fileRepos.get(fid)!.add(repo);
    }
  }
  const pair = new Map<string, number>();
  for (const set of fileRepos.values()) {
    const rs = [...set];
    if (rs.length < 2) continue;
    for (let i = 0; i < rs.length; i++)
      for (let j = i + 1; j < rs.length; j++) {
        const k = [rs[i], rs[j]].sort().join("\u0000");
        pair.set(k, (pair.get(k) ?? 0) + 1);
      }
  }

  const pos = new Map<string, { x: number; y: number }>();
  const nodes: DNode[] = list.map((repo, i) => {
    const a = (i / N) * 2 * Math.PI - Math.PI / 2;
    const x = R * Math.cos(a), y = R * Math.sin(a);
    pos.set(repo.repo, { x, y });
    return { id: `repo:${repo.repo}`, type: "project", project: repo.repo, label: repo.repo, val: repoHubVal(repo.n), x, y, z: 0, fx: x, fy: y, fz: 0 };
  });
  const links: DLink[] = [];
  for (const [k, c] of pair) {
    const [a, b] = k.split("\u0000");
    if (!pos.has(a) || !pos.has(b)) continue;
    links.push({ source: `repo:${a}`, target: `repo:${b}`, kind: "shared", weight: c });
  }
  return { nodes, links };
}

export function buildLayout(mode: LayoutMode, data: GraphData, showFiles: boolean): DGraph {
  switch (mode) {
    case "repos": return buildRepos(data, showFiles);
    case "hub": return buildHub(data, showFiles);
    case "constellation": return buildConstellation(data);
    default: return buildOriginal(data, showFiles);
  }
}

export const LAYOUT_LABELS: Record<LayoutMode, string> = {
  original: "Original",
  repos: "Repos (clusters)",
  hub: "Hub & spoke",
  constellation: "Constellation",
};
