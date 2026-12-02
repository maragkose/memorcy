/**
 * Readable archive: open any archived file as it was at a point in time,
 * including files since deleted at the source. Restore and future parsers both
 * read through here, so they see archived and live files the same way.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { ArchiveDir, snapshotId, type FileEntry, type Manifest } from "./store.ts";

export interface Located {
  snapshot: string;
  entry: FileEntry;
}

export class ArchiveReader {
  private cache = new Map<string, Manifest>();

  constructor(readonly dir: ArchiveDir) {}

  async manifest(id: string): Promise<Manifest> {
    let m = this.cache.get(id);
    if (!m) {
      m = await this.dir.readManifest(id);
      if (this.cache.size >= 8) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(id, m);
    }
    return m;
  }

  /** Snapshot ids at or before `at`, newest first. */
  async snapshotsUpTo(at?: Date): Promise<string[]> {
    const ids = await this.dir.snapshots();
    const limit = at ? snapshotId(at) : null;
    return (limit ? ids.filter((id) => id <= limit) : ids).reverse();
  }

  /** The newest copy of a file at or before `at`, even if the file was deleted later. */
  async findFile(source: string, rel: string, at?: Date): Promise<Located | null> {
    for (const id of await this.snapshotsUpTo(at)) {
      const entry = (await this.manifest(id)).files.find((f) => f.s === source && f.p === rel);
      if (entry) return { snapshot: id, entry };
    }
    return null;
  }

  /**
   * Latest copy of every file matching `match`, searching back from `at`. With
   * `onlyAt`, only files present in the snapshot at `at` (the state then).
   */
  async select(match: (f: FileEntry) => boolean, opts: { at?: Date; onlyAt?: boolean } = {}): Promise<Located[]> {
    const found = new Map<string, Located>();
    const ids = await this.snapshotsUpTo(opts.at);
    for (const id of opts.onlyAt ? ids.slice(0, 1) : ids) {
      for (const entry of (await this.manifest(id)).files) {
        const k = `${entry.s}\0${entry.p}`;
        if (!found.has(k) && match(entry)) found.set(k, { snapshot: id, entry });
      }
    }
    return [...found.values()];
  }

  /** The original bytes, chunk by chunk, each checked against its hash. */
  async *readFile(entry: FileEntry): AsyncGenerator<Buffer> {
    for (const h of entry.chunks) yield await this.dir.getChunk(h);
  }

  async readAll(entry: FileEntry): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const b of this.readFile(entry)) parts.push(b);
    return Buffer.concat(parts);
  }

  /** Write the file to `target` (atomically, original mode and mtime), for readers that need a real file. */
  async materialize(entry: FileEntry, target: string): Promise<void> {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.memorcy-partial`;
    const fh = await fsp.open(tmp, "w", entry.mode || 0o600);
    try {
      for await (const b of this.readFile(entry)) await fh.write(b);
    } finally {
      await fh.close();
    }
    const t = new Date(entry.mtime);
    await fsp.utimes(tmp, t, t);
    await fsp.rename(tmp, target);
  }
}

/** `*` within a path segment, `**` across segments, `?` one character. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
