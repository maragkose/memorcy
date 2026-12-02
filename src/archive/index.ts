/**
 * Archive operations used by the CLI, the daemon and the web UI. The archive
 * directory is the source of truth; the Postgres catalog (`store.archive`) is
 * an index over it and can be rebuilt with `reindex`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Config } from "../core/config.ts";
import type { ArchiveCatalogRow, Store } from "../store/types.ts";
import { ArchiveReader, globToRegExp, type Located } from "./read.ts";
import { archiveSources, type ArchiveSource } from "./sources.ts";
import { ArchiveDir, type FileEntry, type Manifest } from "./store.ts";
import { takeSnapshot, type SnapshotOptions, type SnapshotResult } from "./snapshot.ts";

export { ArchiveReader } from "./read.ts";
export type { FileEntry, Manifest } from "./store.ts";

export const openArchive = (cfg: Config) => new ArchiveDir(cfg.archive.dir, cfg.archive.level);

function sourceMap(home?: string): Map<string, ArchiveSource> {
  return new Map(archiveSources(home).map((s) => [s.id, s]));
}

export function catalogRows(m: Manifest, home?: string): ArchiveCatalogRow[] {
  const sources = sourceMap(home);
  return m.files.map((f) => ({
    source: f.s,
    path: f.p,
    size: f.size,
    mtime: new Date(f.mtime).toISOString(),
    hash: f.hash,
    sessionKey: sources.get(f.s)?.sessionKey?.(f.p) ?? null,
  }));
}

async function record(store: Store, r: SnapshotResult & { manifest: Manifest }, home?: string) {
  return store.archive.recordSnapshot(
    { id: r.manifest.id, takenAt: r.takenAt, sources: r.manifest.sources, files: r.files, bytesRaw: r.bytesRaw, bytesNew: r.bytesNew, newChunks: r.newChunks, seconds: r.seconds, errors: r.errors.length },
    catalogRows(r.manifest, home),
  );
}

/** Take a snapshot and update the catalog. */
export async function snapshotNow(cfg: Config, store: Store, opts: SnapshotOptions = {}) {
  const r = await takeSnapshot(cfg.archive, opts);
  const catalog = r.manifest ? await record(store, r as SnapshotResult & { manifest: Manifest }, opts.home) : null;
  return { ...r, catalog };
}

/** Rebuild the catalog from the manifests on disk. */
export async function reindex(cfg: Config, store: Store, home?: string): Promise<number> {
  const dir = openArchive(cfg);
  await store.archive.clear();
  const ids = await dir.snapshots();
  for (const id of ids) {
    const m = await dir.readManifest(id);
    const bytesRaw = m.files.reduce((n, f) => n + f.size, 0);
    await store.archive.recordSnapshot(
      { id, takenAt: m.takenAt, sources: m.sources, files: m.files.length, bytesRaw, bytesNew: 0, newChunks: 0, seconds: 0, errors: m.errors.length },
      catalogRows(m, home),
    );
  }
  return ids.length;
}

export interface RestoreRequest {
  session?: string;
  glob?: string; // matched against `<source>/<path>`
  all?: boolean;
  at?: Date;
  to?: string;
  inPlace?: boolean;
  force?: boolean;
  home?: string;
}

export interface RestoreResult {
  dest: string | null; // null for in-place
  files: Array<{ source: string; path: string; snapshot: string; target: string; status: "written" | "exists" }>;
}

export async function restore(cfg: Config, req: RestoreRequest): Promise<RestoreResult> {
  const picks = [req.session, req.glob, req.all].filter(Boolean).length;
  if (picks !== 1) throw new Error("choose exactly one of --session, --path, --all");
  const sources = sourceMap(req.home);
  const reader = new ArchiveReader(openArchive(cfg));
  let match: (f: FileEntry) => boolean;
  if (req.session) match = (f) => sources.get(f.s)?.sessionKey?.(f.p) === req.session;
  else if (req.glob) {
    const re = globToRegExp(req.glob);
    match = (f) => re.test(`${f.s}/${f.p}`);
  } else match = () => true;
  const found: Located[] = await reader.select(match, { at: req.at, onlyAt: req.all });
  if (found.length === 0) throw new Error("nothing in the archive matches");

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = req.inPlace ? null : path.resolve(req.to ?? path.join(cfg.dataDir, "restore", stamp));
  const files: RestoreResult["files"] = [];
  for (const { snapshot, entry } of found) {
    const src = sources.get(entry.s);
    if (req.inPlace && !src) throw new Error(`unknown source ${entry.s}; restore with --to instead`);
    const target = dest ? path.join(dest, entry.s, ...entry.p.split("/")) : path.join(src!.root, ...entry.p.split("/"));
    if (fs.existsSync(target) && !req.force) {
      files.push({ source: entry.s, path: entry.p, snapshot, target, status: "exists" });
      continue;
    }
    await reader.materialize(entry, target);
    files.push({ source: entry.s, path: entry.p, snapshot, target, status: "written" });
  }
  return { dest, files };
}

/**
 * Which snapshots the retention policy keeps: all from the last `recentDays`,
 * then the newest per day up to `dailyDays`, then the newest per month.
 */
export function retained(ids: string[], takenAt: (id: string) => Date, now: Date, recentDays = 7, dailyDays = 90): Set<string> {
  const keep = new Set<string>();
  const seen = new Set<string>();
  const day = 86_400_000;
  for (const id of [...ids].sort().reverse()) {
    const t = takenAt(id);
    const age = now.getTime() - t.getTime();
    const iso = t.toISOString();
    const bucket = age < recentDays * day ? id : age < dailyDays * day ? `d${iso.slice(0, 10)}` : `m${iso.slice(0, 7)}`;
    if (!seen.has(bucket)) {
      seen.add(bucket);
      keep.add(id);
    }
  }
  return keep;
}

export interface PruneResult {
  keep: string[];
  drop: string[];
  applied: boolean;
  chunksDeleted: number;
  bytesFreed: number;
}

/**
 * Drop snapshots outside the retention policy, except any that hold the last
 * copy of a file, then delete chunks nothing references. Dry run unless `apply`.
 */
export async function prune(cfg: Config, store: Store | null, opts: { apply?: boolean; now?: Date } = {}): Promise<PruneResult> {
  const dir = openArchive(cfg);
  await dir.init();
  const release = await dir.lock();
  try {
    const ids = await dir.snapshots();
    const manifests = new Map<string, Manifest>();
    for (const id of ids) manifests.set(id, await dir.readManifest(id));
    const keep = retained(ids, (id) => new Date(manifests.get(id)!.takenAt), opts.now ?? new Date());

    const covered = new Set<string>();
    for (const id of keep) for (const f of manifests.get(id)!.files) covered.add(`${f.s}\0${f.p}`);
    for (const id of [...ids].reverse()) {
      if (keep.has(id)) continue;
      const files = manifests.get(id)!.files;
      if (files.some((f) => !covered.has(`${f.s}\0${f.p}`))) {
        keep.add(id);
        for (const f of files) covered.add(`${f.s}\0${f.p}`);
      }
    }
    const drop = ids.filter((id) => !keep.has(id));
    const result: PruneResult = { keep: ids.filter((id) => keep.has(id)), drop, applied: !!opts.apply, chunksDeleted: 0, bytesFreed: 0 };
    if (!opts.apply) {
      const g = await collect(dir, [...keep].map((id) => manifests.get(id)!), false);
      return { ...result, ...g };
    }
    for (const id of drop) await dir.deleteSnapshot(id);
    if (store && drop.length) await store.archive.forgetSnapshots(drop);
    const g = await collect(dir, [...keep].map((id) => manifests.get(id)!), true);
    return { ...result, ...g };
  } finally {
    await release();
  }
}

/** Chunks no manifest references; deleted when `apply`. Caller holds the lock. */
async function collect(dir: ArchiveDir, manifests: Manifest[], apply: boolean) {
  const live = new Set<string>();
  for (const m of manifests) for (const f of m.files) for (const h of f.chunks) live.add(h);
  let chunksDeleted = 0;
  let bytesFreed = 0;
  for await (const h of dir.chunkHashes()) {
    if (live.has(h)) continue;
    chunksDeleted++;
    bytesFreed += apply ? await dir.deleteChunk(h) : (await fsp.stat(path.join(dir.root, "chunks", h.slice(0, 2), `${h}.zst`))).size;
  }
  return { chunksDeleted, bytesFreed };
}

export interface VerifyResult {
  snapshots: number;
  files: number;
  chunks: number;
  missing: string[];
  corrupt: string[];
  badFiles: string[];
}

/**
 * Check every chunk the manifests reference exists. With `full`, also
 * decompress the latest snapshot's files and check each file hash.
 */
export async function verify(cfg: Config, opts: { full?: boolean } = {}): Promise<VerifyResult> {
  const dir = openArchive(cfg);
  const ids = await dir.snapshots();
  const refs = new Set<string>();
  let files = 0;
  for (const id of ids) {
    const m = await dir.readManifest(id);
    files += m.files.length;
    for (const f of m.files) for (const h of f.chunks) refs.add(h);
  }
  const missing = [...refs].filter((h) => !dir.hasChunk(h));
  const corrupt: string[] = [];
  const badFiles: string[] = [];
  if (opts.full && ids.length) {
    const m = await dir.readManifest(ids.at(-1)!);
    for (const f of m.files) {
      const hash = crypto.createHash("sha256");
      try {
        for (const h of f.chunks) hash.update(await dir.getChunk(h));
        if (hash.digest("hex") !== f.hash) badFiles.push(`${f.s}/${f.p}`);
      } catch (err) {
        corrupt.push(`${f.s}/${f.p}: ${(err as Error).message}`);
      }
    }
  }
  return { snapshots: ids.length, files, chunks: refs.size, missing, corrupt, badFiles };
}
