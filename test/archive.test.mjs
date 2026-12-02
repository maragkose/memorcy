/**
 * Raw session archive against a fake home directory. The catalog test also
 * needs a throwaway Postgres (MEM_TEST_PG=true).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { cutPoint, MAX_CHUNK } from "../src/archive/cdc.ts";
import { ArchiveDir } from "../src/archive/store.ts";
import { takeSnapshot } from "../src/archive/snapshot.ts";
import { ArchiveReader, globToRegExp } from "../src/archive/read.ts";
import { prune, restore, retained, snapshotNow, verify } from "../src/archive/index.ts";
import { openPgStore } from "../src/store/pg/index.ts";
import { startPostgres } from "./harness.mjs";

const UUID = "11111111-2222-3333-4444-555555555555";

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

/** A home with a transcript, a chat database in WAL mode, a Copilot session and one multi-chunk file. */
function fakeHome(home) {
  write(path.join(home, `.cursor/projects/proj/agent-transcripts/${UUID}/${UUID}.jsonl`), '{"role":"user","text":"hello"}\n');
  const db = path.join(home, `.cursor/chats/abc/${UUID}/store.db`);
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const d = new DatabaseSync(db);
  d.exec("PRAGMA journal_mode=WAL; CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)");
  const put = d.prepare("INSERT INTO blobs VALUES (?, ?)");
  for (let i = 0; i < 50; i++) put.run(`b${i}`, crypto.randomBytes(2000));
  write(path.join(home, `.cursor/chats/abc/${UUID}/meta.json`), '{"title":"t"}');
  write(path.join(home, ".copilot/session-state/s1/events.jsonl"), '{"type":"user.message"}\n');
  const idle = new DatabaseSync(path.join(home, ".copilot/session-store.db"));
  idle.exec("PRAGMA journal_mode=WAL; CREATE TABLE sessions (id TEXT); INSERT INTO sessions VALUES ('s1')");
  idle.close();
  write(path.join(home, ".copilot/pkg/ignored.bin"), "not archived");
  write(path.join(home, ".cursor/projects/proj/big.bin"), crypto.randomBytes(9 * 1024 * 1024));
  return d; // open, so the WAL holds the writes
}

const cfgFor = (root) => ({
  dataDir: root,
  archive: { enabled: true, dir: path.join(root, "archive"), intervalMs: 0, level: 3, jobs: 2, sources: [], exclude: [] },
});

async function tmp(t, name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), `memorcy-${name}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("chunk boundaries survive an insert near the start", () => {
  const data = crypto.randomBytes(12 * 1024 * 1024);
  const cuts = (buf) => {
    const out = [];
    for (let off = 0; off < buf.length; ) {
      const n = cutPoint(buf, off, Math.min(buf.length - off, MAX_CHUNK * 2));
      out.push(crypto.createHash("sha256").update(buf.subarray(off, off + n)).digest("hex"));
      off += n;
    }
    return out;
  };
  const a = cuts(data);
  const b = cuts(Buffer.concat([data.subarray(0, 1000), Buffer.from("inserted"), data.subarray(1000)]));
  const shared = b.filter((h) => a.includes(h)).length;
  assert.ok(a.length >= 4, `expected several chunks, got ${a.length}`);
  assert.ok(shared >= a.length - 2, `only ${shared} of ${a.length} chunks shared`);
});

test("glob matching", () => {
  assert.ok(globToRegExp("cursor-chats/**/store.db").test("cursor-chats/abc/u/store.db"));
  assert.ok(globToRegExp("copilot-cli/*.db").test("copilot-cli/session-store.db"));
  assert.ok(!globToRegExp("copilot-cli/*.db").test("copilot-cli/a/b.db"));
});

test("snapshot, dedupe, restore, delete, prune", async (t) => {
  const root = await tmp(t, "archive");
  const home = path.join(root, "home");
  const cfg = cfgFor(root);
  const live = fakeHome(home);
  t.after(() => live.close());

  const first = await takeSnapshot(cfg.archive, { home });
  assert.ok(first.id);
  const paths = first.manifest.files.map((f) => `${f.s}/${f.p}`).sort();
  assert.deepEqual(paths, [
    "copilot-cli/session-state/s1/events.jsonl",
    "copilot-cli/session-store.db",
    `cursor-chats/abc/${UUID}/meta.json`,
    `cursor-chats/abc/${UUID}/store.db`,
    "cursor-projects/proj/big.bin",
    `cursor-projects/proj/agent-transcripts/${UUID}/${UUID}.jsonl`,
  ].sort());
  assert.ok(first.manifest.files.find((f) => f.p.endsWith("big.bin")).chunks.length >= 2);
  assert.deepEqual(first.errors, []);

  await t.test("an idle database is copied as is, without opening it", () => {
    const db = path.join(home, ".copilot/session-store.db");
    assert.ok(!fs.existsSync(`${db}-wal`) && !fs.existsSync(`${db}-shm`), "snapshot left SQLite side files");
    const entry = first.manifest.files.find((f) => f.p === "session-store.db");
    assert.equal(entry.hash, crypto.createHash("sha256").update(fs.readFileSync(db)).digest("hex"));
  });

  await t.test("an unchanged run writes nothing", async () => {
    const again = await takeSnapshot(cfg.archive, { home });
    assert.equal(again.id, null);
    assert.equal(again.bytesRead, 0);
  });

  await t.test("restore --all round-trips bytes, and the SQLite copy has the WAL rows", async () => {
    const r = await restore(cfg, { all: true, to: path.join(root, "out"), home });
    assert.equal(r.files.length, 6);
    const big = fs.readFileSync(path.join(home, ".cursor/projects/proj/big.bin"));
    assert.ok(fs.readFileSync(path.join(root, "out/cursor-projects/proj/big.bin")).equals(big));
    const copy = new DatabaseSync(path.join(root, `out/cursor-chats/abc/${UUID}/store.db`), { readOnly: true });
    assert.equal(copy.prepare("SELECT count(*) AS n FROM blobs").get().n, 50);
    copy.close();
  });

  await t.test("an append stores only the tail", async () => {
    fs.appendFileSync(path.join(home, ".cursor/projects/proj/big.bin"), crypto.randomBytes(100_000));
    const r = await takeSnapshot(cfg.archive, { home, now: new Date(Date.now() + 1000) });
    assert.ok(r.id);
    assert.equal(r.changed, 1);
    assert.ok(r.newChunks <= 2, `${r.newChunks} new chunks`);
  });

  await t.test("a deleted session stays restorable", async () => {
    fs.rmSync(path.join(home, ".cursor/projects/proj/agent-transcripts"), { recursive: true });
    const r = await takeSnapshot(cfg.archive, { home, now: new Date(Date.now() + 2000) });
    assert.equal(r.files, 5);
    const out = await restore(cfg, { session: `cursor::${UUID}`, to: path.join(root, "sess"), home });
    assert.deepEqual(out.files.map((f) => f.path).sort(), [`abc/${UUID}/meta.json`, `abc/${UUID}/store.db`, `proj/agent-transcripts/${UUID}/${UUID}.jsonl`].sort());
    const reader = new ArchiveReader(new ArchiveDir(cfg.archive.dir));
    const hit = await reader.findFile("cursor-projects", `proj/agent-transcripts/${UUID}/${UUID}.jsonl`);
    assert.equal((await reader.readAll(hit.entry)).toString(), '{"role":"user","text":"hello"}\n');
  });

  await t.test("in-place restore leaves existing files alone", async () => {
    const r = await restore(cfg, { glob: "cursor-*/**", inPlace: true, home });
    assert.equal(r.files.filter((f) => f.status === "written").length, 1);
    assert.ok(fs.existsSync(path.join(home, `.cursor/projects/proj/agent-transcripts/${UUID}/${UUID}.jsonl`)));
  });

  await t.test("prune keeps the only copy of a deleted file", async () => {
    const later = new Date(Date.now() + 400 * 86_400_000);
    const r = await prune(cfg, null, { apply: true, now: later });
    const kept = new ArchiveReader(new ArchiveDir(cfg.archive.dir));
    assert.ok(await kept.findFile("cursor-projects", `proj/agent-transcripts/${UUID}/${UUID}.jsonl`), "transcript lost");
    assert.ok(r.keep.length >= 2);
    const v = await verify(cfg, { full: true });
    assert.deepEqual([v.missing, v.corrupt, v.badFiles], [[], [], []]);
  });
});

test("retention buckets", () => {
  const now = new Date("2026-10-24T12:00:00Z");
  const ids = [];
  for (let h = 0; h < 24 * 200; h += 6) ids.push(new Date(now.getTime() - h * 3_600_000).toISOString().replace(/:/g, "-"));
  const at = (id) => new Date(id.replace(/T(\d\d)-(\d\d)-(\d\d)/, "T$1:$2:$3"));
  const keep = retained(ids, at, now);
  const recent = ids.filter((id) => now - at(id) < 7 * 86_400_000);
  assert.ok(recent.every((id) => keep.has(id)));
  const daily = [...keep].filter((id) => now - at(id) >= 7 * 86_400_000 && now - at(id) < 90 * 86_400_000);
  assert.equal(new Set(daily.map((id) => id.slice(0, 10))).size, daily.length);
  assert.ok(keep.size < ids.length / 2);
});

test("SQLite copy is consistent while another process writes", async (t) => {
  const root = await tmp(t, "archive-sqlite");
  const home = path.join(root, "home");
  const db = path.join(home, ".copilot/session-store.db");
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const init = new DatabaseSync(db);
  init.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT)");
  init.close();
  const writer = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const d = new DatabaseSync(${JSON.stringify(db)}, { timeout: 5000 });
    const ins = d.prepare("INSERT INTO t (a, b) VALUES (?, ?)");
    const end = Date.now() + 3000;
    let i = 0;
    while (Date.now() < end) { d.exec("BEGIN"); for (let k = 0; k < 50; k++) { const v = String(i++).repeat(20); ins.run(v, v); } d.exec("COMMIT"); }
  `], { stdio: "ignore" });
  const exited = once(writer, "close");
  t.after(() => writer.kill());
  const cfg = cfgFor(root);
  cfg.archive.sources = ["copilot-cli"];
  await new Promise((r) => setTimeout(r, 300));
  for (let n = 0; n < 3; n++) {
    const r = await takeSnapshot(cfg.archive, { home, now: new Date(Date.now() + n * 1000) });
    assert.deepEqual(r.errors, []);
    const out = path.join(root, `out${n}`);
    await restore(cfg, { all: true, to: out, home });
    const copy = new DatabaseSync(path.join(out, "copilot-cli/session-store.db"), { readOnly: true });
    assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const { rows, bad } = copy.prepare("SELECT count(*) AS rows, sum(a <> b) AS bad FROM t").get();
    assert.equal(rows % 50, 0, "a transaction was split");
    assert.equal(bad ?? 0, 0);
    copy.close();
  }
  await exited;
});

test("catalog tracks files, sessions and deletions", { skip: process.env.MEM_TEST_PG !== "true" && "set MEM_TEST_PG=true" }, async (t) => {
  const store = await openPgStore(await startPostgres(t));
  t.after(() => store.close());
  const root = await tmp(t, "archive-catalog");
  const home = path.join(root, "home");
  const live = fakeHome(home);
  t.after(() => live.close());
  const cfg = cfgFor(root);

  const r1 = await snapshotNow(cfg, store, { home });
  assert.deepEqual(r1.catalog, { added: 6, changed: 0, deleted: 0 });
  const files = await store.archive.files({ sessionKey: `cursor::${UUID}` });
  assert.equal(files.length, 3);

  fs.rmSync(path.join(home, ".cursor/projects/proj/agent-transcripts"), { recursive: true });
  fs.rmSync(path.join(home, ".cursor/chats"), { recursive: true });
  const r2 = await snapshotNow(cfg, store, { home, now: new Date(Date.now() + 1000) });
  assert.equal(r2.catalog.deleted, 3);
  const s = await store.archive.summary();
  assert.equal(s.snapshots, 2);
  assert.equal(s.deleted, 3);
  assert.equal(s.deletedSessions, 1);
  assert.equal((await store.archive.files({ deleted: true })).length, 3);
});
