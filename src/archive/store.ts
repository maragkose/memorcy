/**
 * On-disk archive: zstd chunks named by the SHA-256 of their bytes, plus one
 * manifest per snapshot listing every file and its chunks.
 *
 *   <root>/index.json                  format and chunking parameters
 *   <root>/chunks/ab/<sha256>.zst
 *   <root>/snapshots/<id>.json.zst     <id> is the snapshot time, sortable
 *   <root>/tmp/                        partial writes, renamed into place
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { AVG_CHUNK, MAX_CHUNK, MIN_CHUNK } from "./cdc.ts";

const zstdCompress = promisify(zlib.zstdCompress);
const zstdDecompress = promisify(zlib.zstdDecompress);

export const FORMAT = 1;

export interface FileEntry {
  /** Source id, e.g. `cursor-chats`. */
  s: string;
  /** Path relative to the source root, with `/` separators. */
  p: string;
  /** Bytes of the stored content (for SQLite, the consistent copy). */
  size: number;
  mtime: number;
  mode: number;
  /** SHA-256 of the stored content. */
  hash: string;
  chunks: string[];
  sqlite?: true;
  /** Source stat fingerprint; an equal value next run means unchanged. */
  k: string;
}

export interface Manifest {
  format: number;
  id: string;
  takenAt: string;
  sources: string[];
  files: FileEntry[];
  errors: Array<{ s: string; p: string; error: string }>;
}

const sha256 = (b: Uint8Array) => crypto.createHash("sha256").update(b).digest("hex");

export const snapshotId = (d: Date) => d.toISOString().replace(/:/g, "-");

export class ArchiveDir {
  constructor(readonly root: string, private readonly level = 9) {}

  private dir(...p: string[]) {
    return path.join(this.root, ...p);
  }

  async init(): Promise<void> {
    for (const d of ["chunks", "snapshots", "tmp"]) await fsp.mkdir(this.dir(d), { recursive: true, mode: 0o700 });
    await fsp.chmod(this.root, 0o700);
    const index = this.dir("index.json");
    try {
      const cur = JSON.parse(await fsp.readFile(index, "utf8")) as { format: number };
      if (cur.format !== FORMAT) throw new Error(`archive format ${cur.format} at ${this.root}; this memorcy reads format ${FORMAT}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const body = { format: FORMAT, chunker: { kind: "fastcdc-gear-sha256", min: MIN_CHUNK, avg: AVG_CHUNK, max: MAX_CHUNK }, hash: "sha256", compression: "zstd", created: new Date().toISOString() };
      await this.writeAtomic(index, Buffer.from(JSON.stringify(body, null, 2) + "\n"));
    }
  }

  /** A temp path on the archive's disk, so renames into place are atomic. */
  tmpPath(name: string): string {
    return this.dir("tmp", `${process.pid}-${crypto.randomBytes(6).toString("hex")}-${name}`);
  }

  private async writeAtomic(target: string, data: Uint8Array): Promise<void> {
    const tmp = this.tmpPath(path.basename(target));
    await fsp.writeFile(tmp, data, { mode: 0o600 });
    await fsp.rename(tmp, target);
  }

  private chunkPath(hash: string): string {
    return this.dir("chunks", hash.slice(0, 2), `${hash}.zst`);
  }

  /** Store a chunk unless present. Returns its hash and the bytes written (0 if it existed). */
  async putChunk(data: Buffer): Promise<{ hash: string; stored: number }> {
    const hash = sha256(data);
    const target = this.chunkPath(hash);
    if (fs.existsSync(target)) return { hash, stored: 0 };
    const packed = await zstdCompress(data, { params: { [zlib.constants.ZSTD_c_compressionLevel]: this.level } });
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await this.writeAtomic(target, packed);
    return { hash, stored: packed.length };
  }

  async getChunk(hash: string): Promise<Buffer> {
    const data = await zstdDecompress(await fsp.readFile(this.chunkPath(hash)));
    if (sha256(data) !== hash) throw new Error(`archive chunk ${hash} is corrupt`);
    return data;
  }

  hasChunk(hash: string): boolean {
    return fs.existsSync(this.chunkPath(hash));
  }

  async *chunkHashes(): AsyncGenerator<string> {
    for (const sub of await fsp.readdir(this.dir("chunks")).catch(() => [] as string[])) {
      for (const f of await fsp.readdir(this.dir("chunks", sub))) if (f.endsWith(".zst")) yield f.slice(0, -4);
    }
  }

  async deleteChunk(hash: string): Promise<number> {
    const p = this.chunkPath(hash);
    const { size } = await fsp.stat(p);
    await fsp.unlink(p);
    return size;
  }

  /** Snapshot ids, oldest first. */
  async snapshots(): Promise<string[]> {
    const files = await fsp.readdir(this.dir("snapshots")).catch(() => [] as string[]);
    return files.filter((f) => f.endsWith(".json.zst")).map((f) => f.slice(0, -9)).sort();
  }

  async readManifest(id: string): Promise<Manifest> {
    const raw = await zstdDecompress(await fsp.readFile(this.dir("snapshots", `${id}.json.zst`)));
    return JSON.parse(raw.toString("utf8")) as Manifest;
  }

  async writeManifest(m: Manifest): Promise<void> {
    const packed = await zstdCompress(Buffer.from(JSON.stringify(m)), { params: { [zlib.constants.ZSTD_c_compressionLevel]: this.level } });
    await this.writeAtomic(this.dir("snapshots", `${m.id}.json.zst`), packed);
  }

  async deleteSnapshot(id: string): Promise<void> {
    await fsp.unlink(this.dir("snapshots", `${id}.json.zst`));
  }

  /** Bytes on disk for chunks and manifests. */
  async usage(): Promise<{ chunks: number; chunkBytes: number; snapshotBytes: number }> {
    let chunks = 0;
    let chunkBytes = 0;
    for await (const h of this.chunkHashes()) {
      chunks++;
      chunkBytes += (await fsp.stat(this.chunkPath(h))).size;
    }
    let snapshotBytes = 0;
    for (const id of await this.snapshots()) snapshotBytes += (await fsp.stat(this.dir("snapshots", `${id}.json.zst`))).size;
    return { chunks, chunkBytes, snapshotBytes };
  }

  /** Remove partial writes left by a crash. Only call while holding the lock. */
  async clearTmp(): Promise<void> {
    for (const f of await fsp.readdir(this.dir("tmp")).catch(() => [] as string[])) await fsp.rm(this.dir("tmp", f), { force: true, recursive: true });
  }

  /** One writer at a time across processes (daemon, CLI). A lock whose process is gone is taken over. */
  async lock(): Promise<() => Promise<void>> {
    const file = this.dir("lock");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await fsp.writeFile(file, `${process.pid} ${os.hostname()}\n`, { flag: "wx", mode: 0o600 });
        return async () => { await fsp.rm(file, { force: true }); };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const pid = Number((await fsp.readFile(file, "utf8").catch(() => "")).split(" ")[0]);
        if (pid && pid !== process.pid && alive(pid)) throw new Error(`archive is busy (pid ${pid})`);
        await fsp.rm(file, { force: true });
      }
    }
    throw new Error("could not lock the archive");
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
