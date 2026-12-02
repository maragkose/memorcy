import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import { MaintenanceJobs } from "../src/daemon/jobs.ts";
import { parseSkipPrefixes, projectSkipped } from "../src/core/config.ts";
import { openPgStore } from "../src/store/pg/index.ts";
import { startPostgres } from "./harness.mjs";
import { canonicalRepo, clearGitRootCache } from "../src/core/repos.ts";
import {
  backfillBacklog, classifyBacklogDoc, claimBacklogItem, docIdentity, docStatusFrom, fingerprintFor,
  setBacklogStatus, statusFromDoc, upsertBacklogItem,
} from "../src/core/backlog.ts";
import { DEFAULT_BACKLOG_SKIP } from "../src/core/config.ts";

test("maintenance is serial and duplicate ticks coalesce while active or queued", async () => {
  const jobs = new MaintenanceJobs();
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = jobs.run("sync", async () => {
    order.push("sync");
    await gate;
    order.push("sync done");
  });
  const second = jobs.run("patterns", async () => { order.push("patterns"); });
  for (let i = 0; i < 1000; i++) {
    assert.equal(jobs.run("sync", async () => assert.fail("duplicate sync")), first);
    assert.equal(jobs.run("patterns", async () => assert.fail("duplicate patterns")), second);
  }
  await Promise.resolve();
  assert.deepEqual(order, ["sync"]);
  release();
  await jobs.idle();
  assert.deepEqual(order, ["sync", "sync done", "patterns"]);
  await jobs.run("sync", async () => { order.push("next sync"); });
  assert.equal(order.at(-1), "next sync");
});

test("maintenance errors reach callers without blocking subsequent work", async () => {
  const jobs = new MaintenanceJobs();
  const failed = jobs.run("sync", async () => { throw new Error("failed sync"); });
  let ran = false;
  const next = jobs.run("patterns", async () => { ran = true; });
  await assert.rejects(failed, /failed sync/);
  await next;
  assert.equal(ran, true);
  await jobs.run("sync", async () => {});
});

test("skip prefixes match cursor temp chats and reject tiny prefixes", () => {
  assert.deepEqual(parseSkipPrefixes("tmp-cursor-chat-"), ["tmp-cursor-chat-"]);
  assert.deepEqual(parseSkipPrefixes("tmp-cursor-chat-\nscratch-eval-"), ["tmp-cursor-chat-", "scratch-eval-"]);
  assert.deepEqual(parseSkipPrefixes(""), []);
  assert.throws(() => parseSkipPrefixes("ab", { strict: true }), /at least 3/);
  assert.equal(projectSkipped("tmp-cursor-chat-00tj5ejj", ["tmp-cursor-chat-"]), true);
  assert.equal(projectSkipped("tmp-cursor-chatroom", ["tmp-cursor-chat-"]), false);
  assert.equal(projectSkipped("home-me-memorcy", ["tmp-cursor-chat-"]), false);
});

test("backlog topic and document kind", () => {
  assert.equal(canonicalRepo("home-me-acme-db"), "acme-db");
  assert.equal(canonicalRepo("home-me-ai-acme-db"), "acme-db");
  assert.equal(canonicalRepo("home-me-ai-ai-toolbox"), "ai-toolbox");
  assert.equal(canonicalRepo("home-me-dev-ai-acme-db"), "acme-db");
  assert.equal(canonicalRepo(undefined), "unscoped");
  assert.equal(classifyBacklogDoc({ path: "docs/RFC-12.md" }), "rfc");
  assert.equal(classifyBacklogDoc({ path: "notes/My proposal.md", title: "My proposal" }), "proposal");
  assert.equal(classifyBacklogDoc({ path: "plan/feature-backlog-view-v1.md" }), "plan");
  assert.equal(classifyBacklogDoc({ path: "docs/spec.md" }), "spec");
  assert.equal(classifyBacklogDoc({ path: "ideas.md" }), "idea");
  assert.equal(classifyBacklogDoc({ path: "README.md" }), null);
  assert.equal(classifyBacklogDoc({ path: "pkg/node_modules/plan/readme.md" }), null);
  const doc = fingerprintFor({ path: "/tmp/plan.md" });
  const text = fingerprintFor({ topic: "acme-db", kind: "task", text: "Check logs" });
  assert.equal(doc, "doc:/tmp/plan.md");
  assert.equal(text, fingerprintFor({ topic: "acme-db", kind: "task", text: "  check   logs " }));
  assert.notEqual(text, fingerprintFor({ topic: "acme-db", kind: "idea", text: "check logs" }));
});

test("dev is a location folder, stripped as many times as it nests", () => {
  assert.equal(canonicalRepo("home-me-dev-ai-graphdb"), "graphdb");
  assert.equal(canonicalRepo("home-me-ai-graphdb"), "graphdb");
  assert.equal(canonicalRepo("home-me-dev-memorcy"), "memorcy");
  assert.equal(canonicalRepo("home-me-dev-kvstore"), "kvstore");
  assert.equal(canonicalRepo("home-me-demo-26518"), "demo-26518");
});

test("backlog skip list drops reviews, archives, generated output, and skill docs", () => {
  const skip = DEFAULT_BACKLOG_SKIP;
  assert.equal(classifyBacklogDoc({ path: "/r/night-rider/x/reviews/slice-05-spec.md" }, skip), null);
  assert.equal(classifyBacklogDoc({ path: "/r/graphdb-spec-review-findings.md" }, skip), null);
  assert.equal(classifyBacklogDoc({ path: "/r/docs/Archive/old-plan/x.md" }, skip), null);
  assert.equal(classifyBacklogDoc({ path: "/r/TICKET-1_output/plan/x.md" }, skip), null);
  assert.equal(classifyBacklogDoc({ path: "/r/skills/plan-writer/SKILL.md", title: "implementation plan" }, skip), null);
  assert.equal(classifyBacklogDoc({ path: "/r/GRAPHDB-IMPLEMENTATION-SPEC-v2.md", title: "GRAPHDB IMPLEMENTATION SPEC v2" }, skip), "spec");
});

test("a file's own status line maps onto a suggested backlog status", () => {
  assert.equal(docStatusFrom("---\ntitle: x\nstatus: In Progress\n---\n# x"), "in progress");
  assert.equal(docStatusFrom("# RFC\n\n**Status:** Draft\n"), "draft");
  assert.equal(docStatusFrom("# RFC\n\n| Field | Value |\n|---|---|\n| Status | Implemented |\n"), "implemented");
  assert.equal(docStatusFrom("# Plan\n\n```yaml\nstatus: open\n```\n"), undefined);
  assert.equal(statusFromDoc("in progress"), "in_progress");
  assert.equal(statusFromDoc("implemented"), "done");
  assert.equal(statusFromDoc("superseded by RFC-9"), "dropped");
  assert.equal(statusFromDoc("draft"), undefined);
});

test("a moved clone keeps the same backlog identity", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "memorcy-move-"));
  const realHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    process.env.HOME = realHome;
    await rm(home, { recursive: true, force: true });
  });
  for (const root of ["ai/graphdb", "dev/ai/graphdb"]) {
    await mkdir(path.join(home, root, ".git"), { recursive: true });
  }
  clearGitRootCache();
  const before = docIdentity(path.join(home, "ai/graphdb/SPEC.md"));
  const after = docIdentity(path.join(home, "dev/ai/graphdb/SPEC.md"));
  assert.equal(before.relPath, "SPEC.md");
  assert.equal(after.fingerprint, before.fingerprint);
  assert.match(after.fingerprint, /:SPEC\.md$/);
  assert.equal(docIdentity("/no-repo-here/plan.md").fingerprint, "doc:/no-repo-here/plan.md");
});

test("claim keeps a second upsert in progress and scopes the project", {
  skip: process.env.MEM_TEST_PG !== "true",
  timeout: 60_000,
}, async (t) => {
  const cfg = await startPostgres(t);
  const store = await openPgStore(cfg);
  const db = new pg.Pool({ connectionString: cfg.pg.url, max: 1 });
  t.after(async () => {
    await store.close();
    await db.end();
  });

  const plan = await upsertBacklogItem(store, {
    text: "Backlog plan",
    kind: "plan",
    project: "home-me-acme-db",
    path: "/tmp/plan.md",
    source_table: "document",
    source_id: "/tmp/plan.md",
  });
  const otherId = await upsertBacklogItem(store, {
    text: "Other plan",
    kind: "plan",
    project: "home-me-other",
    path: "/tmp/other.md",
    source_table: "document",
    source_id: "/tmp/other.md",
  });
  await assert.rejects(() => setBacklogStatus(store, otherId, "in_progress", "worker"));
  const scoped = await claimBacklogItem(store, { agent: "worker", topic: "acme-db" });
  assert.equal(scoped?.id, plan);
  assert.equal(scoped?.status, "in_progress");
  const again = await upsertBacklogItem(store, {
    text: "Backlog spec",
    kind: "spec",
    project: "home-me-acme-db",
    path: "/tmp/plan.md",
    source_table: "document",
    source_id: "/tmp/plan.md",
  });
  assert.equal(again, plan);
  const { rows } = await db.query("SELECT kind, status FROM backlog_item WHERE fingerprint = $1", [plan]);
  assert.equal(rows[0].kind, "spec");
  assert.equal(rows[0].status, "in_progress");
  const other = await claimBacklogItem(store, { agent: "worker", topic: "acme-db" });
  assert.equal(other, null);
  await assert.rejects(() => setBacklogStatus(store, plan, "in_progress", "worker"));
  const done = await setBacklogStatus(store, plan, "done", "worker");
  assert.equal(done.status, "done");

  // A claimed row under the old absolute path follows the repo to its new home.
  const home = await mkdtemp(path.join(os.tmpdir(), "memorcy-backfill-"));
  const realHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    process.env.HOME = realHome;
    await rm(home, { recursive: true, force: true });
  });
  const repo = path.join(home, "dev/ai/graphdb");
  await mkdir(path.join(repo, ".git"), { recursive: true });
  const spec = path.join(repo, "SPEC.md");
  await writeFile(spec, "# Spec\n\n**Status:** In progress\n");
  clearGitRootCache();
  const oldPath = path.join(home, "ai/graphdb/SPEC.md");
  await db.query(
    `INSERT INTO backlog_item (id, fingerprint, text, kind, status, claimed_by, topic, source_table, source_id)
     VALUES ($1, $1, 'Spec', 'spec', 'in_progress', 'worker', 'unscoped', 'document', $2),
            ('doc:/gone/plan.md', 'doc:/gone/plan.md', 'Gone', 'plan', 'open', NULL, 'unscoped', 'document', '/gone/plan.md')`,
    [`doc:${oldPath}`, oldPath],
  );
  await store.documents.upsert({ path: spec, title: "SPEC", content: "# Spec\n\n**Status:** In progress\n" });
  const result = await backfillBacklog(store, { skip: [] });
  // The done /tmp/plan.md row above has no document and no new home.
  assert.equal(result.keptMissing, 1);
  const { rows: moved } = await db.query(
    "SELECT fingerprint, status, claimed_by, topic, doc_status FROM backlog_item WHERE source_id = $1",
    [spec],
  );
  assert.equal(moved.length, 1);
  assert.equal(moved[0].fingerprint, "doc:graphdb:SPEC.md");
  assert.equal(moved[0].topic, "graphdb");
  assert.equal(moved[0].status, "in_progress");
  assert.equal(moved[0].claimed_by, "worker");
  assert.equal(moved[0].doc_status, "in progress");
  const { rows: leftovers } = await db.query("SELECT fingerprint FROM backlog_item WHERE fingerprint = ANY($1)", [
    [`doc:${oldPath}`, "doc:/gone/plan.md"],
  ]);
  assert.deepEqual(leftovers, []);
});

