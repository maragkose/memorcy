/**
 * Content-defined chunking (FastCDC with normalized chunking). Boundaries depend
 * on content, so an insert or append shifts only the chunks around it and the
 * rest deduplicate against earlier snapshots.
 */
import crypto from "node:crypto";
import type fs from "node:fs";

export const MIN_CHUNK = 256 * 1024;
export const AVG_CHUNK = 1024 * 1024;
export const MAX_CHUNK = 4 * 1024 * 1024;

/** Part of the archive format: changing it changes every boundary. */
const GEAR = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) t[i] = crypto.createHash("sha256").update(`memorcy-gear-${i}`).digest().readUInt32BE(0);
  return t;
})();

// The hash shifts left, so its high bits carry the most context; masks use them.
const MASK_S = (0xffffffff << (32 - 22)) >>> 0; // harder before the average size
const MASK_L = (0xffffffff << (32 - 18)) >>> 0; // easier after it

/** Length of the next chunk in buf[off, off + len); callers pass at least MAX_CHUNK bytes unless at end of file. */
export function cutPoint(buf: Uint8Array, off: number, len: number): number {
  if (len <= MIN_CHUNK) return len;
  const n = Math.min(len, MAX_CHUNK);
  const normal = Math.min(AVG_CHUNK, n);
  let hash = 0;
  let i = MIN_CHUNK;
  for (; i < normal; i++) {
    hash = ((hash << 1) + GEAR[buf[off + i]!]!) >>> 0;
    if ((hash & MASK_S) === 0) return i + 1;
  }
  for (; i < n; i++) {
    hash = ((hash << 1) + GEAR[buf[off + i]!]!) >>> 0;
    if ((hash & MASK_L) === 0) return i + 1;
  }
  return n;
}

/** Chunks of an open file, in order. Each yielded buffer is a fresh copy. */
export async function* chunkFile(fh: fs.promises.FileHandle): AsyncGenerator<Buffer> {
  const buf = Buffer.allocUnsafe(MAX_CHUNK * 2);
  let start = 0;
  let end = 0;
  let eof = false;
  for (;;) {
    if (!eof && end - start < MAX_CHUNK) {
      if (start > 0) {
        buf.copy(buf, 0, start, end);
        end -= start;
        start = 0;
      }
      while (end < buf.length) {
        const { bytesRead } = await fh.read(buf, end, buf.length - end, null);
        if (bytesRead === 0) {
          eof = true;
          break;
        }
        end += bytesRead;
      }
    }
    if (end === start) return;
    const cut = cutPoint(buf, start, end - start);
    yield Buffer.from(buf.subarray(start, start + cut));
    start += cut;
  }
}
