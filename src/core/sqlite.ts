/**
 * Reading other tools' SQLite databases without disturbing them. A normal open,
 * even read-only, of a WAL database leaves `-wal`/`-shm` files beside it, so an
 * idle database is opened immutable and a busy one is copied with VACUUM INTO.
 */
import fsp from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/** A write transaction is in flight or not yet checkpointed. */
export async function pendingWrites(file: string): Promise<boolean> {
  for (const side of ["-wal", "-journal"]) {
    const st = await fsp.stat(file + side).catch(() => null);
    if (st && st.size > 0) return true;
  }
  return false;
}

export async function looksLikeSqlite(file: string): Promise<boolean> {
  const fh = await fsp.open(file, "r");
  try {
    const head = Buffer.alloc(16);
    await fh.read(head, 0, 16, 0);
    return head.toString("latin1") === "SQLite format 3\0";
  } finally {
    await fh.close();
  }
}

/** Open without locks or side files. Only for files nothing writes to while open. */
export async function openImmutable(file: string): Promise<DatabaseSync> {
  const { DatabaseSync } = await import("node:sqlite");
  const url = pathToFileURL(file);
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url, { readOnly: true });
}

/** A transactionally consistent copy, WAL included, without blocking the writer for long. */
export async function vacuumInto(src: string, dest: string): Promise<void> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(src, { readOnly: true, timeout: 10_000 });
  try {
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  await fsp.chmod(dest, 0o600);
}

/**
 * Run `read` against a consistent view of a live database: in place when it is
 * idle and stays unchanged while read, otherwise on a VACUUM INTO copy at `tmp`.
 */
export async function readLiveSqlite<T>(file: string, tmp: string, read: (db: DatabaseSync) => T): Promise<T> {
  if (!(await pendingWrites(file))) {
    const before = await fsp.stat(file);
    let out: T | undefined;
    let ok = false;
    const db = await openImmutable(file);
    try {
      out = read(db);
      ok = true;
    } catch {
      // a concurrent writer can make an immutable read fail; retry on a copy
    } finally {
      db.close();
    }
    const after = await fsp.stat(file).catch(() => null);
    if (ok && after && after.size === before.size && after.mtimeMs === before.mtimeMs && !(await pendingWrites(file))) return out as T;
  }
  await vacuumInto(file, tmp);
  try {
    const db = await openImmutable(tmp);
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}
