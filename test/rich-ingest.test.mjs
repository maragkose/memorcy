/**
 * Tool calls and full histories from Cursor chat databases. The ingest test
 * also needs a throwaway Postgres (MEM_TEST_PG=true).
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readFields } from "../src/adapters/cursor/protobuf.ts";
import { mergeOrder, messageText, readChatHistory } from "../src/adapters/cursor/chatdb.ts";
import { CursorAdapter } from "../src/adapters/cursor.ts";
import { projectSlug } from "../src/core/repos.ts";
import { scrubSecrets } from "../src/core/graph.ts";
import { openImmutable } from "../src/core/sqlite.ts";
import { capText, errorLine, exitCode, failureLines, interpretTool } from "../src/ingest/tools.ts";
import { mainCommand, toolDrafts } from "../src/patterns/engine.ts";
import { backfill } from "../src/ingest/backfill.ts";
import { openPgStore } from "../src/store/pg/index.ts";
import pg from "pg";
import { startPostgres } from "./harness.mjs";

const varint = (n) => {
  const out = [];
  while (n > 127) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
};
const field = (no, payload) =>
  Buffer.isBuffer(payload) ? Buffer.concat([varint(no * 8 + 2), varint(payload.length), payload]) : Buffer.concat([varint(no * 8), varint(payload)]);
const node = (ids, ts, workspace) =>
  Buffer.concat([...ids.map((id) => field(1, Buffer.from(id, "hex"))), ...(workspace ? [field(9, Buffer.from(workspace))] : []), field(26, ts)]);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

/** A store.db shaped like Cursor's: JSON messages and protobuf context nodes. */
function chatDb(file, { workspace, summarized = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB)");
  const put = db.prepare("INSERT INTO blobs VALUES (?, ?)");
  const blob = (data) => {
    const b = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    const id = sha(b);
    put.run(id, b);
    return id;
  };
  const sys = blob({ role: "system", content: "You are an assistant." });
  const u1 = blob({ role: "user", content: [{ type: "text", text: "<user_info>os</user_info>\n<user_query>\nrun the tests\n</user_query>" }] });
  const a1 = blob({ role: "assistant", content: [{ type: "text", text: "Running them." }, { type: "tool-call", toolCallId: "c1", toolName: "Shell", args: { command: "npm test", description: "tests" } }] });
  const t1 = blob({ role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "Shell", result: "Exit code: 1\nTOKEN=abc123 failed" }] });
  const a2 = blob({ role: "assistant", content: [{ type: "tool-call", toolCallId: "c2", toolName: "Read", args: { path: "/repo/src/a.ts" } }] });
  const t2 = blob({ role: "tool", content: [{ type: "tool-result", toolCallId: "c2", toolName: "Read", result: "x".repeat(20000) }] });
  const a3 = blob({ role: "assistant", content: [{ type: "tool-call", toolCallId: "c3", toolName: "StrReplace", args: { path: "/repo/missing.ts", old_string: "a", new_string: "b" } }] });
  const t3 = blob({ role: "tool", content: [{ type: "tool-result", toolCallId: "c3", toolName: "StrReplace", result: "not found" }], providerOptions: { cursor: { highLevelToolCallResult: { isError: true } } } });
  const summary = blob({ role: "user", content: [{ type: "text", text: "<summary>\nEarlier: ran the tests.\n</summary>" }] });
  const u2 = blob({ role: "user", content: [{ type: "text", text: "<user_query>now fix it</user_query>" }] });
  const a4 = blob({ role: "assistant", content: [{ type: "text", text: "Fixed." }, { type: "tool-call", toolCallId: "c4", toolName: "ApplyPatch", args: "*** Begin Patch\n*** Update File: /repo/src/a.ts\n@@\n-a\n+b\n*** End Patch" }] });
  const t4 = blob({ role: "tool", content: [{ type: "tool-result", toolCallId: "c4", toolName: "ApplyPatch", result: "ok" }] });
  blob(node([sys, u1, a1], 1_000, workspace));
  blob(node([sys, u1, a1, t1, a2, t2], 2_000, workspace));
  blob(node([sys, u1, a1, t1, a2, t2, a3, t3], 3_000, workspace));
  const last = summarized ? [sys, summary, u2, a4, t4] : [sys, u1, a1, t1, a2, t2, a3, t3, u2, a4, t4];
  const root = blob(node(last, 4_000, workspace));
  const meta = { agentId: path.basename(path.dirname(file)), latestRootBlobId: root, name: "Fix tests", createdAt: 1_000 };
  db.prepare("INSERT INTO meta VALUES ('0', ?)").run(Buffer.from(JSON.stringify(meta)).toString("hex"));
  db.close();
}

async function tmp(t, name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), `memorcy-${name}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("protobuf fields", () => {
  const buf = Buffer.concat([field(1, Buffer.from("ab")), field(26, 1792770863179)]);
  assert.deepEqual(readFields(buf).map((f) => [f.no, f.wire]), [[1, 2], [26, 0]]);
  assert.equal(readFields(buf)[1].value, 1792770863179);
  assert.throws(() => readFields(Buffer.from([0x0a, 0x10, 0x01])), /length past end/);
});

test("history order survives a summary", () => {
  const msgs = new Map(["sys", "a", "b", "c", "d", "S"].map((k) => [k, {}]));
  const order = mergeOrder(
    [
      { ids: ["sys", "S", "c", "d"], ts: 3 },
      { ids: ["sys", "a", "b"], ts: 1 },
      { ids: ["sys", "a", "b", "c"], ts: 2 },
    ],
    msgs,
  );
  assert.deepEqual(order.map((o) => o.id), ["sys", "a", "b", "S", "c", "d"]);
  assert.deepEqual(order.map((o) => o.ts), [1, 1, 1, 3, 2, 3]);
});

test("chat database: full history, paired tool calls, readable text", async (t) => {
  const dir = await tmp(t, "chatdb");
  const file = path.join(dir, "store.db");
  chatDb(file, { workspace: "file:///home/me/repo", summarized: true });
  const db = await openImmutable(file);
  const h = readChatHistory(db);
  db.close();
  assert.equal(h.workspace, "file:///home/me/repo");
  assert.equal(h.meta.name, "Fix tests");
  assert.equal(h.messages.length, 12);
  const text = h.messages.map(messageText).filter(Boolean);
  assert.deepEqual(text, ["run the tests", "Running them.", "now fix it", "Fixed."]);
  assert.deepEqual(h.toolCalls.map((c) => [c.callId, c.name, c.isError]), [["c1", "Shell", false], ["c2", "Read", false], ["c3", "StrReplace", true], ["c4", "ApplyPatch", false]]);
  assert.ok(!fs.existsSync(`${file}-wal`) && !fs.existsSync(`${file}-shm`));
});

test("tool meaning", () => {
  assert.deepEqual(interpretTool("Shell", { command: "make -j8" }), { tool: "shell", command: "make -j8", files: [], summary: "make -j8" });
  assert.equal(interpretTool("CallDynamicTool", { namespace: "cursor", toolName: "AwaitShell", arguments: { shell_id: "1" } }).tool, "shell-wait");
  assert.equal(interpretTool("CallDynamicTool", { namespace: "jira", toolName: "search", arguments: { query: "bug" } }).tool, "mcp:jira/search");
  assert.deepEqual(interpretTool("ApplyPatch", "*** Begin Patch\n*** Add File: /a\n*** Delete File: /b\n*** Update File: /c").files, [
    { path: "/a", op: "write" },
    { path: "/b", op: "delete" },
    { path: "/c", op: "edit" },
  ]);
  assert.deepEqual(interpretTool("ReadFile", { path: "/x.md" }).files, [{ path: "/x.md", op: "read" }]);
});

test("secret scrubbing", () => {
  const s = scrubSecrets(
    [
      "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "TOKEN=plain-value",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "postgres://user:hunter2@db:5432/x",
      '{"password": "pa55"}',
      "key glpat-ABCDEFGHIJKLMNOPQRSTUV and sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----",
    ].join("\n"),
  );
  for (const leaked of ["ghp_abc", "plain-value", "eyJhbG", "hunter2", "pa55", "glpat-", "sk-proj-", "AAAA"]) assert.ok(!s.includes(leaked), `${leaked} survived:\n${s}`);
  const code = "const key = sha256(data);\nPWD=/home/me\nprimary_key: id";
  assert.equal(scrubSecrets(code), code);
});

test("long text keeps head and tail", () => {
  const t = capText("a".repeat(100) + "b".repeat(100), 40);
  assert.ok(t.startsWith("a".repeat(30)) && t.endsWith("b".repeat(10)) && t.includes("160 characters elided"));
  assert.equal(capText("short", 40), "short");
  const emoji = "🙂".repeat(100);
  for (const max of [39, 40, 41]) assert.ok(capText(emoji, max).isWellFormed(), `max ${max}`);
});

test("projectSlug matches Cursor's folder names", () => {
  assert.equal(projectSlug("/home/me/dev/memorcy"), "home-me-dev-memorcy");
  assert.equal(projectSlug("/home/me/.cursor"), "home-me-cursor");
});

test("ingest stores tool calls, derives commands and files, and is idempotent", { skip: process.env.MEM_TEST_PG !== "true" && "set MEM_TEST_PG=true" }, async (t) => {
  const pgCfg = await startPostgres(t);
  const store = await openPgStore(pgCfg);
  t.after(() => store.close());
  const db = new pg.Client({ connectionString: pgCfg.pg.url });
  db.on("error", () => {}); // Postgres stops before this client if an assertion fails
  await db.connect();
  const versions = async () => Object.fromEntries((await db.query("SELECT id, xmin::text AS v FROM tool_call")).rows.map((r) => [r.id, r.v]));
  const root = await tmp(t, "rich");
  const home = path.join(root, ".cursor");
  const withTranscript = "aaaaaaaa-0000-0000-0000-000000000001";
  const chatOnly = "bbbbbbbb-0000-0000-0000-000000000002";
  const transcript = path.join(home, "projects/home-me-repo/agent-transcripts", withTranscript, `${withTranscript}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(
    transcript,
    [
      { role: "user", message: { content: [{ type: "text", text: "<user_query>run the tests</user_query>" }] } },
      { role: "assistant", message: { content: [{ type: "text", text: "Running them." }, { type: "tool_use", name: "Shell", input: { command: "npm test" } }] } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  const stale = path.join(home, "projects/zz-moved-from/agent-transcripts", withTranscript, `${withTranscript}.jsonl`);
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "stale copy" }] } }) + "\n");
  fs.utimesSync(stale, new Date(1_000), new Date(1_000));
  chatDb(path.join(home, "chats/h1", withTranscript, "store.db"), { workspace: "file:///home/me/repo" });
  chatDb(path.join(home, "chats/h2", chatOnly, "store.db"), { workspace: "file:///home/me/other.repo", summarized: true });
  fs.writeFileSync(path.join(home, "chats/h2", chatOnly, "meta.json"), JSON.stringify({ title: "Chat only", createdAtMs: 1_000 }));

  const cfg = { sources: { cursorHome: home }, cursor: { skipPrefixes: [] }, dataDir: root, ingest: { resultBytes: 4096 }, patterns: { tools: false } };
  const adapter = new CursorAdapter(cfg);
  const run = async () => {
    await backfill(store, cfg, adapter);
    return {
      calls: await store.toolCalls.count(),
      ran: await store.maintenance.count("ran"),
      touched: await store.maintenance.count("touched"),
      prompts: await store.maintenance.count("prompt"),
    };
  };
  const first = await run();
  const before = await versions();
  assert.deepEqual(await run(), first, "second ingest changed the counts");
  assert.deepEqual(await versions(), before, "unchanged tool calls were rewritten, bloating the BM25 index");

  const a = `cursor::${withTranscript}`;
  const calls = await store.toolCalls.list(a);
  assert.deepEqual(calls.map((c) => [c.tool, c.argsText]), [["shell", "npm test"], ["read", "/repo/src/a.ts"], ["edit", "/repo/missing.ts"], ["edit", "*** Begin Patch"]]);
  assert.ok(calls[0].result.includes("TOKEN=***") && !calls[0].result.includes("abc123"));
  assert.equal(calls[1].resultBytes, 20000);
  assert.ok(calls[1].result.length < 4200 && calls[1].result.includes("elided"));
  assert.equal(calls[2].isError, true);
  assert.deepEqual(calls[0].ref, { source: "cursor-chats", path: `h1/${withTranscript}/store.db`, blob: calls[0].ref.blob });

  const content = await store.sessions.content(a);
  assert.equal(content.project, "home-me-repo", "an older copy of a moved chat replaced the current one");
  assert.ok(!content.prompts.some((p) => p.text === "stale copy"));
  assert.deepEqual(content.commands, ["npm test"], "the transcript's command was counted twice");
  assert.ok(content.files.includes("/repo/src/a.ts"));
  assert.ok(!content.files.includes("/repo/missing.ts"), "a failed edit touched its file");

  const b = await store.sessions.content(`cursor::${chatOnly}`);
  assert.equal(b.project, "home-me-other-repo");
  assert.equal(b.title, "Chat only");
  assert.deepEqual(b.prompts.map((p) => p.text), ["run the tests", "Running them.", "now fix it", "Fixed."]);
  assert.equal(await store.toolCalls.count(`cursor::${chatOnly}`), 4);
  assert.equal(first.calls, 8);

  // A call that is gone is deleted, a changed one updated, the rest left alone.
  await store.toolCalls.replace(a, [calls[0], { ...calls[1], result: "changed" }]);
  const after = await versions();
  assert.deepEqual(Object.keys(after).filter((id) => id.startsWith(a)).sort(), [calls[0].id, calls[1].id].sort());
  assert.equal(after[calls[0].id], before[calls[0].id]);
  assert.notEqual(after[calls[1].id], before[calls[1].id]);
  assert.equal((await store.toolCalls.get(calls[1].id)).result, "changed");
  await db.end();
});

test("tool outcomes: exit codes, error lines, and failing-command traps", () => {
  assert.equal(exitCode("Exit code: 2\n\nCommand output:\n..."), 2);
  assert.equal(exitCode("ok\n<exited with exit code 0>"), 0);
  assert.equal(exitCode("no marker"), undefined);
  assert.equal(errorLine("Exit code: 1\nsrc/a.ts(3,5): error TS2339: nope"), "src/a.ts(N,N): error TSN: nope");
  assert.equal(mainCommand("cd /repo && export X=1; npm run build"), "npm run build");
  assert.equal(mainCommand("(cd build && make -j4 2>&1 | tail -20)"), "make -j4 2>&1");

  const shell = (args, failed, result) => ({ session: `s${args.length}`, project: "p", tool: "shell", args, failed, ...(result ? { result } : {}) });
  const tools = [
    ...Array.from({ length: 6 }, () => shell("cd x && cargo test", true, "error[E0425]: cannot find value `y` in /x/src/a.rs")),
    ...Array.from({ length: 14 }, () => shell("cargo test", false)),
    ...Array.from({ length: 9 }, () => shell("grep -r foo .", true)),
    ...Array.from({ length: 9 }, () => shell("ss -ltn | grep 7077", true)),
    ...Array.from({ length: 4 }, () => shell("make", true)),
    ...Array.from({ length: 12 }, (_, i) => ({ session: "e", project: "p", tool: "edit", args: `f${i}`, failed: true, result: `Error: String not found in /src/${"abcdefghijkl"[i]}.ts` })),
    ...Array.from({ length: 100 }, () => ({ session: "e", project: "p", tool: "edit", args: "f", failed: false })),
  ];
  const drafts = toolDrafts({ files: [], commands: [], decisions: [], commits: [], prompts: [], sessions: [], tools }, "*", 90);
  assert.deepEqual(drafts.map((d) => d.key).sort(), ["gotcha:tool:cargo test", "gotcha:tool:edit"], "grep, a pipe into grep, and too few make failures are skipped");
  const cargo = drafts.find((d) => d.key === "gotcha:tool:cargo test");
  assert.equal(cargo.label, "`cargo test` fails in 30% of 20 runs");
  assert.equal(cargo.action, "Known trap: `cargo test` failed in 6 of 20 runs, most often with `error[EN]: cannot find value `y` in /x/src/a.rs`.");
  assert.match(drafts.find((d) => d.key === "gotcha:tool:edit").action, /most often with `Error: String not found in …`/, "one error across files groups without its path");

  assert.deepEqual(failureLines([
    { tool: "shell", argsText: "npm test", result: "Exit code: 1\nError: 2 failing", isError: false },
    { tool: "shell", argsText: "ls", result: "Exit code: 0\na", isError: false },
    { tool: "edit", argsText: "a.ts", result: "Error: String not found", isError: true },
  ]), ["npm test → Error: N failing", "a.ts → Error: String not found"]);
});
