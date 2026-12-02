/**
 * One behavioral contract for the Store, run against a throwaway Postgres
 * (MEM_TEST_PG=true), plus the SurrealDB-to-Postgres migration (also needs
 * MEM_TEST_SURREAL=true and the `surreal` binary).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openPgStore } from "../src/store/pg/index.ts";
import { migrateSurrealToPg, verifyCopy } from "../src/store/migrate.ts";
import { startEnrichmentSubscriber } from "../src/ingest/live.ts";
import { run, startPostgres, startSurreal } from "./harness.mjs";

const ids = (hits) => hits.map((h) => h.id);
const related = (out) => out.flatMap((r) => r.related ?? []).map(String);

async function contract(t, store) {
  const { sessions, documents, commits, search, views, patterns, backlog, maintenance, graph, jobs } = store;
  let s1, s2;

  await t.test("sessions, prompts, commands, files, decisions", async () => {
    await sessions.upsertProject("alpha");
    await sessions.upsertProject("beta");
    assert.deepEqual((await sessions.knownProjects(["alpha", "gamma"])).sort(), ["alpha"]);

    s1 = await sessions.upsert({ tool: "cursor", sessionId: "s1", project: "alpha", title: "Resolver work", startedAt: "2026-10-01T10:00:00.000Z" });
    assert.equal(s1, "cursor::s1");
    assert.equal(await sessions.upsert({ tool: "cursor", sessionId: "s1", project: "alpha" }), s1);
    s2 = await sessions.upsert({ tool: "cursor", sessionId: "s2", project: "beta", title: "Storage work", startedAt: "2026-10-02T10:00:00.000Z" });
    assert.equal(await sessions.exists(s1), true);
    assert.equal(await sessions.exists("cursor::nope"), false);

    await sessions.addPrompt(s1, { role: "user", text: "How does canonicalRepo resolve worktrees?", ts: "2026-10-01T10:01:00.000Z" });
    await sessions.addPrompt(s1, { role: "assistant", text: "It runs git rev-parse in the worktree.", ts: "2026-10-01T10:02:00.000Z" });
    await sessions.addCommand(s1, "npm test");
    await sessions.addCommand(s2, "npm test");
    await sessions.touchFile(s1, "/repo/src/repos.ts", "edit");
    await sessions.touchFile(s2, "/repo/src/repos.ts", "read");
    await sessions.addDecision({ table: "session", id: s1 }, { text: "Use Postgres with pgvector for storage", kind: "tech", confidence: 0.9 });

    const c = await sessions.content(s1);
    assert.equal(c.project, "alpha");
    assert.deepEqual(c.prompts.map((p) => p.role), ["user", "assistant"]);
    assert.deepEqual(c.files, ["/repo/src/repos.ts"]);
    assert.deepEqual(c.commands, ["npm test"]);
    assert.ok(!(await sessions.rawKeys()).includes(s1));
    await sessions.setStatus(s1, "raw");
    assert.ok((await sessions.rawKeys()).includes(s1));

    await sessions.setSummary(s1, { summary: "Fixed canonicalRepo for git worktrees" });
    await sessions.setSummary(s2, { summary: "Planned the Postgres migration with bm25 ranking" });
    assert.ok(!(await sessions.rawKeys()).includes(s1));
    assert.deepEqual((await sessions.referencedFilePaths()).sort(), ["/repo/src/repos.ts"]);
    const detail = await views.sessionDetail(s1);
    assert.equal(detail.status, "ready");
    assert.equal(detail.decisions[0].text, "Use Postgres with pgvector for storage");
  });

  await t.test("documents and commits", async () => {
    await documents.upsert({
      path: "/notes/storage.md", title: "Storage notes", content: "pgvector and bm25 power memorcy search",
      project: "alpha", corpus: "note", tags: ["db"], frontmatter: { status: "draft" }, mtime: "2026-10-03T00:00:00.000Z",
    });
    await documents.upsert({ path: "/notes/storage.md", title: "Storage notes v2" });
    const doc = await documents.get("/notes/storage.md");
    assert.equal(doc.title, "Storage notes v2");
    assert.equal(doc.content, "pgvector and bm25 power memorcy search");
    assert.deepEqual(ids(await documents.byProject("alpha", 5)).length, 1);
    assert.equal((await documents.list({ corpus: "note", q: "storage", limit: 5 }))[0].path, "/notes/storage.md");
    assert.equal(await documents.contentHead("/notes/storage.md", 8), "pgvector");
    await documents.relateMentions("/notes/storage.md", ["src/repos.ts"]);

    await commits.add("/repo", {
      hash: "abc123", message: "Fix canonicalRepo for linked worktrees", author: "m",
      project: "alpha", committedAt: "2026-10-04T00:00:00.000Z", files: ["/repo/src/repos.ts"],
    });
    assert.deepEqual([...(await commits.hashes("/repo"))], ["abc123"]);
    const changed = await views.changedByPaths(["/repo/src/repos.ts"]);
    assert.equal(changed.length, 1);
    assert.equal(changed[0].message, "Fix canonicalRepo for linked worktrees");

    // The same commit in a moved clone stays one commit, reachable from both paths.
    await commits.add("/moved", {
      hash: "abc123", message: "Fix canonicalRepo for linked worktrees", author: "m",
      project: "alpha-moved", committedAt: "2026-10-04T00:00:00.000Z", files: ["/moved/src/repos.ts"],
    });
    assert.equal(await maintenance.count("commit"), 1);
    assert.deepEqual([...(await commits.hashes("/moved"))], ["abc123"]);
    assert.equal((await views.changedByPaths(["/moved/src/repos.ts"])).length, 1);
    assert.equal(await commits.settle(["/repo", "/moved"]), 0, "a commit already under a live repo stays");
    assert.equal(await commits.settle(["/moved"]), 1);
    assert.equal((await search.text("commit", "linked worktrees", { limit: 5 }))[0]?.project, "alpha-moved");
  });

  await t.test("full-text search on every table, with filters", async () => {
    const q = (table, query, opts = {}) => search.text(table, query, { limit: 5, ...opts });
    assert.deepEqual(ids(await q("session", "canonicalRepo worktrees")).slice(0, 1), [s1]);
    assert.deepEqual(await q("session", "canonicalRepo", { project: "beta" }), []);
    assert.deepEqual(await q("prompt", "zzqxv"), []);
    assert.equal((await q("prompt", "worktrees"))[0]?.title, "How does canonicalRepo resolve worktrees?");
    assert.equal((await q("decision", "pgvector"))[0]?.project, "alpha");
    assert.ok((await q("commit", "linked worktrees")).length >= 1);
    assert.ok((await q("document", "pgvector")).some((h) => h.id.includes("storage")));
    assert.ok((await q("document", "Storage")).some((h) => h.id.includes("storage")));
    assert.deepEqual(await q("document", "zzqxv"), []);
    assert.deepEqual(await q("document", "pgvector", { project: "beta" }), []);

    await maintenance.addTags({ table: "session", id: s1 }, ["infra", "infra"]);
    assert.deepEqual(ids(await q("session", "worktrees migration", { tag: "infra" })), [s1]);
    assert.deepEqual(await q("prompt", "worktrees", { tag: "infra" }), []);
  });

  await t.test("graph traversal", async () => {
    const out = related(await graph.traverse({ table: "session", id: s1 }, "->touched->file<-touched<-session"));
    assert.ok(out.some((r) => r.includes("s2")), JSON.stringify(out));
    await assert.rejects(graph.traverse({ table: "session", id: s1 }, "->touched->file; DELETE session"));
    await assert.rejects(graph.traverse({ table: "session", id: s1 }, "->nosuchedge->file"));
  });

  await t.test("backlog claim and status", async () => {
    await backlog.upsert({ fingerprint: "fp1", text: "Write the contract test", kind: "task", topic: "storage", project: "alpha", source_table: "document", source_id: "/notes/storage.md", rel_path: "notes/storage.md", doc_status: null, isDocument: true });
    assert.deepEqual(await backlog.openCandidates({ topic: "storage" }, 5), ["fp1"]);
    assert.equal((await backlog.claim("fp1", "agent-a"))?.claimed_by, "agent-a");
    assert.equal(await backlog.claim("fp1", "agent-b"), null);
    await backlog.upsert({ fingerprint: "fp1", text: "Write the contract test (edited)", kind: "task", topic: "storage", source_table: "document", source_id: "/notes/storage.md", isDocument: true });
    assert.equal(await backlog.status("fp1"), "in_progress");
    assert.equal(await backlog.setStatus("fp1", "open", "done", "agent-a"), null);
    assert.equal((await backlog.setStatus("fp1", "in_progress", "done", "agent-a"))?.status, "done");
    assert.equal((await backlog.countByStatus()).done, 1);
  });

  await t.test("patterns, evidence, prefs", async () => {
    await patterns.upsert({ kind: "tool", key: "npm", label: "Install with npm", score: 0.9, support: 2 }, [{ table: "session", id: s1 }, { table: "session", id: s2 }]);
    await patterns.upsert({ kind: "tool", key: "npm@alpha", label: "npm in alpha", score: 0.8, support: 1, scope: "alpha" }, [{ table: "session", id: s1 }]);
    assert.deepEqual((await patterns.list({ includeMuted: false, scope: "*" })).map((p) => p.key), ["npm"]);
    assert.equal(await patterns.support("npm"), 2);
    assert.equal((await patterns.evidence("npm")).length, 2);
    await patterns.upsertPref("npm", "muted");
    await patterns.applyPref("npm", { muted: true, pinned: false }, true);
    assert.deepEqual(await patterns.list({ includeMuted: false, scope: "alpha" }), []);
    await patterns.setProfile({ hello: "world" });
    assert.deepEqual(await patterns.profile(), { hello: "world" });
    const ev = await patterns.loadEvidence(false);
    assert.equal(ev.sessions.length, 2);
    await patterns.clear();
    assert.deepEqual(await patterns.list({ includeMuted: true, scope: "*" }), []);
    assert.equal((await patterns.prefs()).length, 1);
  });

  await t.test("raw-session notifications", async () => {
    const seen = [];
    const stop = await jobs.onRawSession((key) => seen.push(key));
    try {
      const key = await sessions.upsert({ tool: "cursor", sessionId: "s3", project: "alpha", mtime: "2026-10-05T00:00:00.000Z" });
      assert.equal((await sessions.mtimes()).get(key), null, "an ingesting session must look unseen");
      await delay(300);
      assert.ok(!seen.includes(key), "ingesting must not notify");
      await sessions.setStatus(key, "raw");
      for (let i = 0; i < 100 && !seen.includes(key); i++) await delay(50);
      assert.ok(seen.includes(key), JSON.stringify(seen));
      assert.equal(await sessions.claimRaw(key), true);
      assert.equal(await sessions.claimRaw(key), false);
      assert.ok((await sessions.mtimes()).get(key));
    } finally {
      await stop();
    }
  });

  await t.test("enrichment subscriber: sweep, notify, claim once", async () => {
    const calls = [];
    const provider = {
      id: "fake",
      summarize: async (input) => {
        calls.push(input.sessionId);
        await delay(20);
        return { summary: `summary of ${input.sessionId}`, decisions: [] };
      },
    };
    const writeRaw = async (id) => {
      const key = await sessions.upsert({ tool: "cursor", sessionId: id, project: "alpha" });
      await sessions.addPrompt(key, { role: "user", text: `prompt for ${id}` });
      await sessions.setStatus(key, "raw");
      return key;
    };
    const ready = async (key) => (await views.sessionDetail(key))?.status === "ready";

    const early = await writeRaw("e1");
    const sub = await startEnrichmentSubscriber(store, { patterns: { tools: false } }, provider);
    try {
      await Promise.all([sub.sweep(), sub.sweep()]);
      for (let i = 0; i < 100 && !(await ready(early)); i++) await delay(50);
      assert.ok(await ready(early), "a session left raw is enriched by the sweep");

      const live = await writeRaw("e2");
      for (let i = 0; i < 100 && !(await ready(live)); i++) await delay(50);
      assert.ok(await ready(live), "a raw notification is enriched");

      const mid = await sessions.upsert({ tool: "cursor", sessionId: "e3", project: "alpha" });
      await sub.sweep();
      assert.equal((await views.sessionDetail(mid)).status, "ingesting");
      await sub.sweep();
      assert.deepEqual(calls.filter((c) => c === "e1"), ["e1"]);
      assert.deepEqual(calls.filter((c) => c === "e2"), ["e2"]);
      assert.equal((await views.sessionDetail(live)).summary, "summary of e2");
    } finally {
      await sub.stop();
    }
  });

  await t.test("pins, counts, backup and restore", async () => {
    await maintenance.setPinned({ table: "document", id: "/notes/storage.md" }, true);
    const curated = await maintenance.curated();
    assert.equal(curated.pinned_documents, 1);
    assert.equal(curated.tagged_sessions, 1);
    assert.deepEqual((await maintenance.pinned()).map((p) => p.type), ["document"]);
    assert.equal(await maintenance.count("session"), 6);

    const dir = await mkdtemp(path.join(os.tmpdir(), "memorcy-backup-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, `b${maintenance.backupExt}`);
    await maintenance.backup(file);
    await sessions.delete(s2);
    assert.equal(await sessions.exists(s2), false);
    await maintenance.restore(file);
    assert.equal(await sessions.exists(s2), true);
    assert.deepEqual(ids(await search.text("session", "bm25 migration", { limit: 5 })), [s2]);

    const rebuilt = await maintenance.rebuildTextIndexes();
    assert.ok(rebuilt.some((r) => r.index === "tool_call_bm25") && rebuilt.length >= 8, rebuilt.map((r) => r.index).join(", "));
    assert.ok(rebuilt.every((r) => typeof r.after === "number" && r.after > 0));
    assert.deepEqual(ids(await search.text("session", "bm25 migration", { limit: 5 })), [s2], "search works on the rebuilt index");
  });
}

test("store contract: postgres", { skip: process.env.MEM_TEST_PG !== "true", timeout: 120_000 }, async (t) => {
  const store = await openPgStore(await startPostgres(t));
  t.after(() => store.close());
  await contract(t, store);
});

test("migrate SurrealDB to Postgres keeps every id and curated field", {
  skip: process.env.MEM_TEST_PG !== "true" || process.env.MEM_TEST_SURREAL !== "true",
  timeout: 180_000,
}, async (t) => {
  // Written by the SurrealDB store before it was removed, plus one decision no session or document owns.
  const source = await startSurreal(t);
  await run("surreal", [
    "import", "-e", source.http, "-u", source.user, "-p", source.pass, "--ns", source.namespace, "--db", source.database,
    new URL("./fixtures/surreal-seed.surql", import.meta.url).pathname,
  ]);
  const cfg = await startPostgres(t);
  const key = "cursor::m1";

  const report = await migrateSurrealToPg(source, cfg);
  assert.equal(report.tables.session.written, 1);
  assert.equal(report.tables.ran.written, 2, "repeats are kept");
  await assert.rejects(migrateSurrealToPg(source, cfg), /--force/);

  const checks = await verifyCopy(source, cfg);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
  assert.equal(checks.find((c) => c.name.startsWith("skipped")).actual, 1);

  const dst = await openPgStore(cfg);
  t.after(() => dst.close());
  const detail = await dst.views.sessionDetail(key);
  assert.deepEqual(detail.prompts.map((p) => p.text), ["Plan the migration"]);
  assert.equal(detail.decisions[0].text, "Copy every id");
  assert.deepEqual((await dst.maintenance.pinned()).map((p) => p.type), ["session"]);
  assert.equal((await dst.backlog.get("fpm")).claimed_by, "agent-a");
  assert.deepEqual(await dst.patterns.profile(), { top: ["npm"] });
  assert.equal((await dst.documents.get("/notes/m.md")).title, "M");
  assert.deepEqual((await dst.search.text("session", "migration", { limit: 5 })).map((h) => h.id), [key]);
  assert.equal(await dst.views.node({ table: "decision", id: "orphan" }), null);
});

