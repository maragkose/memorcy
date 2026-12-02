/**
 * Take a snapshot: walk the sources, reuse entries whose files have not changed
 * since the previous snapshot, chunk and store the rest, then write the
 * manifest last so a crash leaves only unreferenced chunks behind.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Config } from "../core/config.ts";
import { looksLikeSqlite, pendingWrites, vacuumInto } from "../core/sqlite.ts";
import { chunkFile } from "./cdc.ts";
import { ArchiveDir, FORMAT, snapshotId, type FileEntry, type Manifest } from "./store.ts";
import { enabledSources, isSqlite, keepFile, type ArchiveSource } from "./sources.ts";

export interface SnapshotResult {
  id: string | null; // null when nothing changed and no manifest was written
  takenAt: string;
  files: number;
  changed: number;
  bytesRaw: number; // total size of the files in the snapshot
  bytesRead: number; // bytes chunked this run
  bytesNew: number; // compressed bytes written this run
  newChunks: number;
  seconds: number;
  errors: Manifest["errors"];
  manifest: Manifest | null;
}

export interface SnapshotOptions {
  home?: string;
  now?: Date;
  signal?: AbortSignal;
  onFile?: (src: string, rel: string, bytes: number) => void;
}

const key = (s: string, p: string) => `${s}\0${p}`;

export async function takeSnapshot(cfg: Config["archive"], opts: SnapshotOptions = {}): Promise<SnapshotResult> {
  const started = Date.now();
  const now = opts.now ?? new Date();
  const dir = new ArchiveDir(cfg.dir, cfg.level);
  await dir.init();
  const release = await dir.lock();
  try {
    await dir.clearTmp();
    const ids = await dir.snapshots();
    const prevId = ids.at(-1);
    const prev = prevId ? await dir.readManifest(prevId) : null;
    const prevByKey = new Map((prev?.files ?? []).map((f) => [key(f.s, f.p), f]));

    const sources = enabledSources(cfg.sources, opts.home);
    const files: FileEntry[] = [];
    const errors: Manifest["errors"] = [];
    const stats = { changed: 0, bytesRead: 0, bytesNew: 0, newChunks: 0 };

    for (const src of sources) {
      for await (const rel of walk(src, cfg.exclude)) {
        opts.signal?.throwIfAborted();
        const abs = path.join(src.root, rel);
        const old = prevByKey.get(key(src.id, rel));
        try {
          const k = await fingerprint(abs, rel);
          if (k === null) continue; // vanished
          if (old && old.k === k) {
            files.push(old);
            continue;
          }
          const entry = await archiveFile(dir, cfg.jobs, src, rel, abs, k, stats);
          if (!entry) continue;
          opts.onFile?.(src.id, rel, entry.size);
          stats.bytesRead += entry.size;
          if (!old || old.hash !== entry.hash) stats.changed++;
          files.push(entry);
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
          errors.push({ s: src.id, p: rel, error: (err as Error).message });
          if (old) files.push(old); // keep the last good copy in this snapshot
        }
      }
    }

    const takenAt = now.toISOString();
    const base = { takenAt, files: files.length, changed: stats.changed, bytesRaw: files.reduce((n, f) => n + f.size, 0), bytesRead: stats.bytesRead, bytesNew: stats.bytesNew, newChunks: stats.newChunks, errors };
    const done = () => (Date.now() - started) / 1000;
    if (prev && sameContent(prev, files, sources)) return { ...base, id: null, seconds: done(), manifest: null };

    let id = snapshotId(now);
    if (prevId && id <= prevId) id = snapshotId(new Date(Date.parse(prev!.takenAt) + 1));
    const manifest: Manifest = { format: FORMAT, id, takenAt, sources: sources.map((s) => s.id), files, errors };
    await dir.writeManifest(manifest);
    return { ...base, id, seconds: done(), manifest };
  } finally {
    await dir.clearTmp().catch(() => undefined);
    await release();
  }
}

/** Same files, same stat fingerprints, same sources: nothing worth a new manifest. */
function sameContent(prev: Manifest, files: FileEntry[], sources: ArchiveSource[]): boolean {
  if (prev.files.length !== files.length) return false;
  if (prev.sources.join() !== sources.map((s) => s.id).join()) return false;
  return prev.files.every((f, i) => f === files[i]);
}

async function* walk(src: ArchiveSource, exclude: string[]): AsyncGenerator<string> {
  const stack: string[] = [""];
  while (stack.length) {
    const relDir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(path.join(src.root, relDir), { withFileTypes: true });
    } catch {
      continue; // root missing or directory gone
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: string[] = [];
    for (const e of entries) {
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!src.skipDir?.(rel)) subdirs.push(rel);
      } else if (e.isFile() && keepFile(src, rel, exclude)) {
        yield rel;
      }
    }
    stack.push(...subdirs.reverse());
  }
}

/** Size and mtime, plus the WAL's for SQLite (writes land there first). Null if the file is gone. */
async function fingerprint(abs: string, rel: string): Promise<string | null> {
  const st = await fsp.stat(abs).catch(() => null);
  if (!st) return null;
  let k = `${st.size}:${st.mtimeMs}`;
  if (isSqlite(rel)) {
    const wal = await fsp.stat(`${abs}-wal`).catch(() => null);
    if (wal) k += `|${wal.size}:${wal.mtimeMs}`;
  }
  return k;
}

interface Stats {
  bytesNew: number;
  newChunks: number;
}

async function archiveFile(dir: ArchiveDir, jobs: number, src: ArchiveSource, rel: string, abs: string, k: string, stats: Stats): Promise<FileEntry | null> {
  const st = await fsp.stat(abs);
  const entry = (r: Content, stable: boolean, sqlite: boolean): FileEntry => ({
    s: src.id,
    p: rel,
    size: r.size,
    mtime: st.mtimeMs,
    mode: st.mode & 0o777,
    hash: r.hash,
    chunks: r.chunks,
    ...(sqlite ? { sqlite: true as const } : {}),
    // A file rewritten while being read gets an empty fingerprint, so the next run reads it again.
    k: stable ? k : "",
  });
  const sameAsBefore = async () => {
    const after = await fsp.stat(abs).catch(() => null);
    return after !== null && after.size === st.size && after.mtimeMs === st.mtimeMs;
  };

  if (!(isSqlite(rel) && (await looksLikeSqlite(abs)))) {
    const r = await storeContent(dir, jobs, abs, stats);
    return entry(r, await sameAsBefore(), false);
  }
  // An idle database (nothing in its WAL or journal) is complete in its main file:
  // copy the bytes as they are. Opening it, even read-only, would leave -wal/-shm files behind.
  if (!(await pendingWrites(abs))) {
    const r = await storeContent(dir, jobs, abs, stats);
    if ((await sameAsBefore()) && !(await pendingWrites(abs))) return entry(r, true, true);
  }
  const tmp = dir.tmpPath(path.basename(rel));
  try {
    await vacuumInto(abs, tmp);
    return entry(await storeContent(dir, jobs, tmp, stats), true, true);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

interface Content {
  size: number;
  hash: string;
  chunks: string[];
}

/** Chunk, hash and store a file's bytes, compressing up to `jobs` chunks at once. */
async function storeContent(dir: ArchiveDir, jobs: number, file: string, stats: Stats): Promise<Content> {
  const fh = await fsp.open(file, "r");
  const hash = crypto.createHash("sha256");
  const chunks: string[] = [];
  let size = 0;
  try {
    const inflight: Array<Promise<void>> = [];
    let failed: unknown = null;
    for await (const chunk of chunkFile(fh)) {
      hash.update(chunk);
      size += chunk.length;
      const i = chunks.push("") - 1;
      inflight.push(
        dir.putChunk(chunk).then(
          (r) => {
            chunks[i] = r.hash;
            if (r.stored) {
              stats.bytesNew += r.stored;
              stats.newChunks++;
            }
          },
          (err: unknown) => {
            failed ??= err;
          },
        ),
      );
      if (inflight.length >= jobs) await inflight.shift();
      if (failed) throw failed;
    }
    await Promise.all(inflight);
    if (failed) throw failed;
  } finally {
    await fh.close();
  }
  return { size, hash: hash.digest("hex"), chunks };
}
