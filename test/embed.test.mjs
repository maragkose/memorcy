/**
 * Embedding queue and note chunking. The queue test runs against a throwaway
 * Postgres (MEM_TEST_PG=true) with a fake embedder, so no model is downloaded.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { hybridSearch } from "../src/core/queries.ts";
import { chunkMarkdown } from "../src/embed/chunk.ts";
import { embedPending } from "../src/embed/worker.ts";
import { citation, retrieve } from "../src/rag/index.ts";
import { openPgStore } from "../src/store/pg/index.ts";
import { startPostgres } from "./harness.mjs";

test("markdown chunks follow headings, stay under the cap, and overlap", () => {
  const para = (n) => `Paragraph ${n} ${"word ".repeat(60)}`.trim();
  const md = [
    "# Setup",
    "Intro line.",
    "## Linux",
    ...Array.from({ length: 12 }, (_, i) => `${para(i)}\n`),
    "```bash",
    "# not a heading",
    "```",
    "# Usage",
    "x".repeat(5000),
  ].join("\n");
  const chunks = chunkMarkdown(md, 1000, 100);

  assert.deepEqual(chunks[0], { heading: "Setup", text: "Intro line." });
  const linux = chunks.filter((c) => c.heading === "Setup > Linux");
  assert.ok(linux.length > 1);
  assert.ok(linux.at(-1).text.includes("# not a heading"), "a fenced # line stays in its section");
  assert.ok(linux[1].text.startsWith(linux[0].text.slice(-100).trim()), "the next chunk repeats the tail of the previous one");
  const usage = chunks.filter((c) => c.heading === "Usage");
  assert.ok(usage.length >= 5, "a long paragraph is split into windows");
  for (const c of chunks) assert.ok(c.text.length <= 1000, `chunk of ${c.text.length} chars`);
  assert.deepEqual(chunkMarkdown("   \n\n"), []);
});

/** A deterministic unit vector per text, and a log of what was embedded. */
function fakeEmbedder(model) {
  const vec = (t) => {
    const h = createHash("sha256").update(t).digest();
    const v = [h[0] + 1, h[1] + 1, h[2] + 1, h[3] + 1];
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  const seen = [];
  return {
    model, dim: 4, seen, vec,
    async documents(texts) { seen.push(...texts); return texts.map(vec); },
    async query(t) { return vec(t); },
  };
}

test("embedding queue: once per text, reuse after re-ingest, prune, model change", {
  skip: process.env.MEM_TEST_PG !== "true" && "set MEM_TEST_PG=true",
  timeout: 120_000,
}, async (t) => {
  const base = await startPostgres(t);
  const cfg = (model) => ({ ...base, embed: "transformers", embedding: { model, dim: 4, threads: 1 } });
  const store = await openPgStore(cfg("fake-a"));
  t.after(() => store.close());
  const e = fakeEmbedder("fake-a");

  const s = await store.sessions.upsert({ tool: "cursor", sessionId: "s1", project: "alpha", title: "Resolver work" });
  const prompts = ["same question", "same question", "a different answer"];
  for (const text of prompts) await store.sessions.addPrompt(s, { role: "user", text });
  await store.sessions.addDecision({ table: "session", id: s }, { text: "Use halfvec for vectors" });
  await store.sessions.setSummary(s, { summary: "Fix the worktree resolver\nCommands: npm test | git status" });
  await store.commits.add("/repo", { hash: "abc123", message: "Fix resolver for worktrees", files: [] });
  await store.documents.upsert({ path: "/home/u/readme.txt", title: "Readme", content: "How to install", corpus: "file" });
  await store.documents.upsert({ path: "/notes/a.md", title: "A", content: "# A\nbody", corpus: "note" });
  await store.documents.setChunks("/notes/a.md", chunkMarkdown("# A\nbody text"));

  const first = await embedPending(store, e);
  assert.equal(first.more, false);
  for (const c of await store.embeddings.coverage()) assert.equal(c.embedded, c.rows, `${c.table} fully embedded`);
  assert.equal(e.seen.filter((x) => x === "same question").length, 1, "identical texts are embedded once");
  const sessionText = e.seen.find((x) => x.startsWith("Resolver work"));
  assert.equal(sessionText, "Resolver work. Fix the worktree resolver", "the Commands line is left out");
  assert.ok(e.seen.includes("A\nbody text"), "note chunks are embedded with their heading");
  assert.ok(e.seen.includes("Readme\nHow to install"));

  assert.equal((await embedPending(store, e)).embedded, 0, "nothing left to do");

  // A re-ingest gives prompts and decisions new ids; their vectors are reused.
  e.seen.length = 0;
  await store.sessions.clearContent(s);
  for (const text of prompts) await store.sessions.addPrompt(s, { role: "user", text });
  await store.sessions.addDecision({ table: "session", id: s }, { text: "Use halfvec for vectors" });
  const again = await embedPending(store, e);
  assert.equal(again.embedded, 0);
  assert.equal(again.reused, 4);
  assert.equal(again.pruned.orphans, 4, "vectors of the deleted rows are dropped");

  await store.sessions.setSummary(s, { summary: "Rewrote the resolver" });
  assert.equal((await embedPending(store, e)).embedded, 1, "a changed text is re-embedded");

  const hits = await store.search.vector("session", e.vec("Resolver work. Rewrote the resolver"), { limit: 3 });
  assert.equal(hits[0]?.id, s);
  const decisions = await store.search.vector("decision", e.vec("Use halfvec for vectors"), { limit: 3 });
  assert.equal(decisions[0]?.title, "Use halfvec for vectors");
  assert.equal((await store.search.vector("session", e.vec("Resolver work. Rewrote the resolver"), { limit: 3, project: "beta" })).length, 0);
  const notes = await store.search.vector("document", e.vec("A\nbody text"), { limit: 3 });
  assert.equal(notes[0]?.id, "/notes/a.md", "a note document matches through its chunk");
  assert.equal(notes[0]?.snippet, "body text");

  const embedQuery = async (texts) => texts.map(e.vec);
  const fused = await hybridSearch(store, "Fix resolver for worktrees", { limit: 10 }, embedQuery);
  const commit = fused.find((h) => h.type === "commit");
  assert.equal(commit?.via, "both", "a hit from keyword and vector search is marked both");
  assert.ok(fused.some((h) => h.via === "vector"), "vector-only hits are marked vector");
  const note = (await retrieve(store, "A\nbody text", { limit: 10 }, embedQuery)).find((s) => s.id === "/notes/a.md");
  assert.equal(note?.snippet, "body text", "recall quotes the matching chunk, not the start of the note");
  assert.match(citation(note), /via (meaning|keywords \+ meaning)/);

  // A new model computes its own set, then the old one is dropped with its indexes.
  const storeB = await openPgStore(cfg("fake-b"));
  t.after(() => storeB.close());
  const b = await embedPending(storeB, fakeEmbedder("fake-b"));
  assert.ok(b.embedded > 0);
  assert.ok(b.pruned.otherModels > 0);
  assert.equal((await store.embeddings.coverage()).reduce((n, c) => n + c.embedded, 0), 0, "old model vectors are gone");
  const db = new pg.Client({ connectionString: base.pg.url });
  await db.connect();
  const { rows } = await db.query(`SELECT indexname FROM pg_indexes WHERE indexname LIKE 'embedding_hnsw_%' ORDER BY 1`);
  await db.end();
  assert.deepEqual(rows.map((r) => r.indexname), [
    "embedding_hnsw_fake_b_4_commit",
    "embedding_hnsw_fake_b_4_decision",
    "embedding_hnsw_fake_b_4_document",
    "embedding_hnsw_fake_b_4_document_chunk",
    "embedding_hnsw_fake_b_4_prompt",
    "embedding_hnsw_fake_b_4_session",
  ], "one index per table for the current model only");
});
