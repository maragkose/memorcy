/**
 * Copilot CLI and VS Code Copilot Chat adapters, and MEM_INGEST_SOURCES.
 * The ingest test needs a throwaway Postgres (MEM_TEST_PG=true).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CopilotAdapter } from "../src/adapters/copilot.ts";
import { VscodeCopilotAdapter, readSession } from "../src/adapters/vscode-copilot.ts";
import { buildAdapters, getAdapter } from "../src/adapters/registry.ts";
import { appSupport, parseIngestSources, SESSION_ADAPTERS } from "../src/core/config.ts";
import { backfill } from "../src/ingest/backfill.ts";
import { search } from "../src/core/queries.ts";
import { snapshotNow } from "../src/archive/index.ts";
import { reingestDeleted, reingestSession, toolCallResult } from "../src/ingest/reingest.ts";
import { toolCallsData } from "../src/serve/data.ts";
import { openPgStore } from "../src/store/pg/index.ts";
import { startPostgres } from "./harness.mjs";

async function tmp(t, name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), `memorcy-${name}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const jsonl = (events) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

async function collect(adapter) {
  const out = [];
  for await (const s of adapter.discover()) {
    const events = [];
    for await (const e of adapter.read(s)) events.push(e);
    out.push({ s, events });
  }
  return out.sort((a, b) => a.s.sessionId.localeCompare(b.s.sessionId));
}

const NEW = "11111111-0000-0000-0000-000000000001";
const OLD = "22222222-0000-0000-0000-000000000002";
const GONE = "33333333-0000-0000-0000-000000000003";
const MOVED = "44444444-0000-0000-0000-000000000004";

function copilotHome(root) {
  const home = path.join(root, ".copilot");
  const repo = path.join(root, "src", "old-repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  write(path.join(home, "session-state", NEW, "workspace.yaml"), `id: ${NEW}\ncwd: /home/me/repo/sub\nsummary: Fix the build\n`);
  write(path.join(home, "session-state", NEW, "events.jsonl"), jsonl([
    { type: "session.start", timestamp: "2026-01-01T10:00:00.000Z", data: { startTime: "2026-01-01T10:00:00.000Z", context: { cwd: "/home/me/repo/sub", gitRoot: "/home/me/repo" } } },
    { type: "user.message", timestamp: "2026-01-01T10:00:01.000Z", data: { content: "run the tests", transformedContent: "<context>…</context> run the tests" } },
    { type: "assistant.message", timestamp: "2026-01-01T10:00:02.000Z", data: { content: "", toolRequests: [] } },
    { type: "tool.execution_start", timestamp: "2026-01-01T10:00:03.000Z", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "npm test", description: "Run tests" } } },
    { type: "tool.execution_start", timestamp: "2026-01-01T10:00:03.000Z", data: { toolCallId: "c2", toolName: "view", arguments: { path: "/home/me/repo/a.ts" } } },
    { type: "tool.execution_complete", timestamp: "2026-01-01T10:00:04.000Z", data: { toolCallId: "c2", success: true, result: { content: "1. const a = 1;" } } },
    { type: "tool.execution_complete", timestamp: "2026-01-01T10:00:05.000Z", data: { toolCallId: "c1", success: true, result: { content: "1 failing\nGITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789" } } },
    { type: "tool.execution_start", timestamp: "2026-01-01T10:00:06.000Z", data: { toolCallId: "c3", toolName: "edit", arguments: { path: "/home/me/repo/gone.ts", old_str: "a", new_str: "b" } } },
    { type: "tool.execution_complete", timestamp: "2026-01-01T10:00:07.000Z", data: { toolCallId: "c3", success: false, error: { message: "file not found", code: "failure" } } },
    { type: "tool.execution_start", timestamp: "2026-01-01T10:00:08.000Z", data: { toolCallId: "c4", toolName: "bash", arguments: { command: "sleep 100" } } },
    { type: "abort", timestamp: "2026-01-01T10:00:09.000Z", data: { reason: "user initiated" } },
    { type: "assistant.message", timestamp: "2026-01-01T10:00:10.000Z", data: { content: "One test fails." } },
  ]) + "{\"type\":\"user.mess");
  // Older CLI versions: a loose file, no working directory anywhere.
  write(path.join(home, "session-state", `${OLD}.jsonl`), jsonl([
    { type: "session.start", timestamp: "2025-12-01T10:00:00.000Z", data: { startTime: "2025-12-01T10:00:00.000Z" } },
    { type: "user.message", timestamp: "2025-12-01T10:00:01.000Z", data: { content: "look around" } },
    { type: "tool.execution_start", timestamp: "2025-12-01T10:00:02.000Z", data: { toolCallId: "o1", toolName: "view", arguments: { path: path.join(repo, "lib", "x.cpp") } } },
    { type: "tool.execution_complete", timestamp: "2025-12-01T10:00:03.000Z", data: { toolCallId: "o1", success: true, result: { content: "int x;" } } },
  ]));
  fs.mkdirSync(path.join(home, "session-state", OLD, "checkpoints"), { recursive: true });
  // The repo is gone from disk: most touched paths share a folder.
  write(path.join(home, "session-state", `${GONE}.jsonl`), jsonl(
    ["/gone/me/proj", "/gone/me/proj/src/a.c", "/gone/me/proj/src/b.c", "/etc/hosts"].map((p, i) => (
      { type: "tool.execution_start", timestamp: "2025-11-01T10:00:00.000Z", data: { toolCallId: `g${i}`, toolName: "view", arguments: { path: p } } }
    )),
  ));
  // The repo has moved since: a repo of the same name exists elsewhere today.
  const moved = path.join(root, "dev", "group", "oldrepo");
  fs.mkdirSync(path.join(moved, ".git"), { recursive: true });
  write(path.join(home, "session-state", `${MOVED}.jsonl`), jsonl(
    ["/gone2/me/oldrepo/src/a.c", "/gone2/me/oldrepo/src/b.c"].map((p, i) => (
      { type: "tool.execution_start", timestamp: "2025-11-01T10:00:00.000Z", data: { toolCallId: `m${i}`, toolName: "view", arguments: { path: p } } }
    )),
  ));
  return { home, repo, moved };
}

test("copilot CLI: prompts, paired tool calls, project and title", async (t) => {
  const root = await tmp(t, "copilot");
  const { home, repo, moved } = copilotHome(root);
  const [cur, old, gone, mv] = await collect(new CopilotAdapter({ sources: { copilotHome: home }, git: { roots: [moved], scanDepth: 0 } }));

  assert.equal(cur.s.project, "home-me-repo", "the git root wins over a subfolder cwd");
  assert.equal(cur.s.title, "Fix the build");
  assert.equal(cur.s.startedAt, "2026-01-01T10:00:00.000Z");
  assert.deepEqual(cur.events.filter((e) => e.kind !== "tool_call").map((e) => [e.actor, e.text]), [["user", "run the tests"], ["assistant", "One test fails."]]);
  const calls = cur.events.filter((e) => e.kind === "tool_call").map((e) => e.call);
  assert.deepEqual(calls.map((c) => [c.callId, c.name, c.isError]), [["c2", "view", false], ["c1", "bash", false], ["c3", "edit", true], ["c4", "bash", false]]);
  assert.equal(calls[2].result, "file not found");
  assert.equal(calls[3].result, undefined, "an aborted call has no result");
  assert.deepEqual(calls[0].ref, { source: "copilot-cli", path: `session-state/${NEW}/events.jsonl`, line: 6 });

  assert.equal(old.s.project, path.join(repo).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, ""), "old sessions take the repo of the first file");
  assert.equal(old.events.filter((e) => e.kind === "tool_call").length, 1);
  assert.equal(gone.s.project, "gone-me-proj", "a repo no longer on disk is the folder most paths share");
  assert.equal(mv.s.project, "gone2-me-oldrepo", "a moved repo is found by name, not by the shared src/ folder");
});

function vscodeUser(root) {
  const user = path.join(root, "Code", "User");
  const ws = path.join(user, "workspaceStorage", "abc123");
  write(path.join(ws, "workspace.json"), JSON.stringify({ folder: "file:///home/me/vs%20repo" }));
  const md = (value) => ({ value, supportThemeIcons: false });
  const fileUri = (p) => ({ $mid: 1, path: p, scheme: "file" });
  write(path.join(ws, "chatSessions", "s1.json"), JSON.stringify({
    version: 3,
    sessionId: "s1",
    creationDate: Date.parse("2026-02-01T09:00:00Z"),
    customTitle: "Add retries",
    requests: [{
      requestId: "r1",
      timestamp: Date.parse("2026-02-01T09:01:00Z"),
      message: { text: "add retries to the client" },
      response: [
        md("I'll read "),
        { kind: "inlineReference", inlineReference: fileUri("/home/me/vs repo/client.py") },
        md("the client."),
        { kind: "prepareToolInvocation", toolName: "copilot_readFile" },
        {
          kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "t1", isComplete: true,
          invocationMessage: { value: "Reading [](file:///home/me/vs%20repo/client.py#1-1), lines 1 to 50", uris: { "file:///home/me/vs%20repo/client.py#1-1": { ...fileUri("/home/me/vs repo/client.py"), fragment: "1-1" } } },
        },
        { kind: "toolInvocationSerialized", toolId: "copilot_replaceString", toolCallId: "t2", isComplete: true, presentation: "hidden", invocationMessage: { value: "Using \"Replace String in File\"" } },
        { kind: "textEditGroup", uri: fileUri("/home/me/vs repo/client.py"), edits: [] },
        { kind: "codeblockUri", uri: fileUri("/home/me/vs repo/client.py"), isEdit: true },
        {
          kind: "toolInvocationSerialized", toolId: "run_in_terminal", toolCallId: "t3", isComplete: true, invocationMessage: { value: "Using \"Run in Terminal\"" },
          toolSpecificData: { kind: "terminal", commandLine: { original: "pytest -q" }, language: "sh" },
        },
        {
          kind: "toolInvocationSerialized", toolId: "copilot_findTextInFiles", toolCallId: "t4", isComplete: true, invocationMessage: { value: "Searching text for `retry`" },
          resultDetails: [{ uri: fileUri("/home/me/vs repo/client.py"), range: { startLineNumber: 12 } }],
        },
        { kind: "textEditGroup", uri: fileUri("/home/me/vs repo/README.md"), edits: [] },
        md(" Done."),
      ],
    }],
  }));
  // Newer VS Code: a mutation log, initial state first.
  write(path.join(ws, "chatSessions", "s2.jsonl"), jsonl([
    { kind: 0, v: { version: 3, sessionId: "s2", creationDate: Date.parse("2026-03-01T09:00:00Z"), requests: [] } },
    { kind: 2, k: ["requests"], v: [{ requestId: "q1", timestamp: Date.parse("2026-03-01T09:01:00Z"), message: { text: "hello" }, response: [] }] },
    { kind: 2, k: ["requests", 0, "response"], v: [md("Hi there.")] },
    { kind: 1, k: ["customTitle"], v: "Greeting" },
  ]));
  return user;
}

test("VS Code Copilot Chat: requests, joined responses, tool calls with files", async (t) => {
  const root = await tmp(t, "vscode");
  const user = vscodeUser(root);
  const [s1, s2] = await collect(new VscodeCopilotAdapter({ sources: { vscodeUser: user } }));

  assert.equal(s1.s.project, "home-me-vs-repo");
  assert.equal(s1.s.title, "Add retries");
  assert.equal(s1.s.startedAt, "2026-02-01T09:00:00.000Z");
  assert.deepEqual(s1.events.filter((e) => e.kind !== "tool_call").map((e) => [e.actor, e.text]), [["user", "add retries to the client"], ["assistant", "I'll read the client. Done."]]);
  const calls = s1.events.filter((e) => e.kind === "tool_call").map((e) => e.call);
  assert.deepEqual(calls.map((c) => [c.name, c.args]), [
    ["copilot_readFile", { message: "Reading /home/me/vs repo/client.py, lines 1 to 50", paths: ["/home/me/vs repo/client.py"] }],
    ["copilot_replaceString", { message: "Using \"Replace String in File\"", paths: ["/home/me/vs repo/client.py"] }],
    ["run_in_terminal", { command: "pytest -q" }],
    ["copilot_findTextInFiles", { message: "Searching text for `retry`" }],
    ["textEditGroup", { paths: ["/home/me/vs repo/README.md"] }],
  ]);
  assert.equal(calls[3].result, "/home/me/vs repo/client.py:12");
  assert.deepEqual(calls[2].ref, { source: "vscode-copilot", path: "workspaceStorage/abc123/chatSessions/s1.json", request: 0, part: 8 });

  assert.equal(s2.s.title, "Greeting");
  assert.deepEqual(s2.events.map((e) => e.text), ["hello", "Hi there."]);
  assert.equal((await readSession(s2.s.sourcePath)).requests.length, 1);
});

test("MEM_INGEST_SOURCES picks the adapters that run", () => {
  assert.deepEqual(parseIngestSources(""), [...SESSION_ADAPTERS]);
  assert.deepEqual(parseIngestSources("none"), []);
  assert.deepEqual(parseIngestSources("vscode-copilot, cursor"), ["cursor", "vscode-copilot"]);
  assert.throws(() => parseIngestSources("cursor,copliot"), /unknown MEM_INGEST_SOURCES id: copliot \(known: cursor, copilot, vscode-copilot, claude, grok\)/);

  const cfg = { sources: { cursorHome: "/nonexistent", copilotHome: "/nonexistent", vscodeUser: "/nonexistent" }, ingest: { sources: ["copilot"] } };
  assert.deepEqual([...buildAdapters(cfg).keys()], ["copilot"]);
  assert.deepEqual([...buildAdapters({ ...cfg, ingest: { sources: [] } }).keys()], []);
  assert.equal(getAdapter(cfg, "vscode-copilot")?.id, "vscode-copilot", "explicit commands reach a disabled adapter");
});

test("copilot and VS Code sessions ingest commands, files, and tool calls", { skip: process.env.MEM_TEST_PG !== "true" && "set MEM_TEST_PG=true" }, async (t) => {
  const store = await openPgStore(await startPostgres(t));
  t.after(() => store.close());
  const root = await tmp(t, "copilot-pg");
  const cfg = {
    sources: { copilotHome: copilotHome(root).home, vscodeUser: vscodeUser(root) },
    dataDir: root,
    ingest: { resultBytes: 4096, sources: ["copilot", "vscode-copilot"] },
    patterns: { tools: false },
  };
  const run = async () => {
    for (const a of buildAdapters(cfg).values()) await backfill(store, cfg, a);
    return { calls: await store.toolCalls.count(), ran: await store.maintenance.count("ran"), touched: await store.maintenance.count("touched") };
  };
  const first = await run();
  assert.deepEqual(await run(), first, "second ingest changed the counts");
  assert.equal(first.calls, 16);

  const cur = await store.sessions.content(`copilot::${NEW}`);
  assert.deepEqual(cur.commands.sort(), ["npm test", "sleep 100"]);
  assert.deepEqual(cur.files, ["/home/me/repo/a.ts"], "a failed edit touched its file");
  const calls = await store.toolCalls.list(`copilot::${NEW}`);
  assert.ok(calls.find((c) => c.callId === "c1").result.includes("GITHUB_TOKEN=***"));

  const vs = await store.sessions.content("vscode-copilot::s1");
  assert.deepEqual(vs.commands, ["pytest -q"]);
  assert.deepEqual([...new Set(vs.files)].sort(), ["/home/me/vs repo/README.md", "/home/me/vs repo/client.py"]);
  assert.equal(vs.project, "home-me-vs-repo");

  // A tool result is found by its content and leads back to its session.
  const hits = await search(store, "failing", { kind: "tool_call" });
  assert.deepEqual(hits.map((h) => [h.id, h.title, h.project]), [[`copilot::${NEW}::c1`, "shell: npm test", "home-me-repo"]]);
  assert.equal((await search(store, "failing", { tool: "shell" })).length, 1);
  assert.equal((await search(store, "failing", { tool: "read" })).length, 0);
  assert.equal((await search(store, "failing", { tool: "shell", project: "home-me-vs-repo" })).length, 0);
});

test("reingest reads sessions deleted at the source from the archive", { skip: process.env.MEM_TEST_PG !== "true" && "set MEM_TEST_PG=true" }, async (t) => {
  const store = await openPgStore(await startPostgres(t));
  t.after(() => store.close());
  const root = await tmp(t, "reingest");
  const { home } = copilotHome(root);
  const user = vscodeUser(appSupport(root)); // ~/.config on Linux, ~/Library/Application Support on macOS
  const cfg = {
    sources: { copilotHome: home, vscodeUser: user },
    dataDir: root,
    ingest: { resultBytes: 12, sources: ["copilot", "vscode-copilot"] },
    patterns: { tools: false },
    archive: { enabled: true, dir: path.join(root, "archive"), intervalMs: 0, level: 3, jobs: 2, sources: [], exclude: [] },
  };
  await snapshotNow(cfg, store, { home: root });
  fs.rmSync(path.join(home, "session-state", NEW), { recursive: true });
  fs.rmSync(path.join(home, "session-state", `${OLD}.jsonl`));
  fs.rmSync(path.join(user, "workspaceStorage", "abc123", "chatSessions", "s1.json"));
  await snapshotNow(cfg, store, { home: root, now: new Date(Date.now() + 1000) });
  assert.deepEqual(await store.archive.deletedSessions(), [`copilot::${NEW}`, `copilot::${OLD}`, "vscode-copilot::s1"]);

  const r = await reingestDeleted(store, cfg, { home: root });
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.done.map((d) => [d.key, d.from]).sort(), [[`copilot::${NEW}`, "archive"], [`copilot::${OLD}`, "archive"], ["vscode-copilot::s1", "archive"]]);
  const cur = await store.sessions.content(`copilot::${NEW}`);
  assert.equal(cur.project, "home-me-repo");
  assert.deepEqual(cur.commands.sort(), ["npm test", "sleep 100"]);
  const calls = await store.toolCalls.list(`copilot::${NEW}`);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].ref.path, `session-state/${NEW}/events.jsonl`, "refs point into the source root, not the temp copy");
  assert.equal((await store.sessions.content("vscode-copilot::s1")).project, "home-me-vs-repo", "the workspace.json comes along");
  assert.deepEqual(fs.readdirSync(path.join(root, "tmp")).filter((f) => f.startsWith("reingest-")), [], "the temp copy is removed");

  assert.equal((await reingestDeleted(store, cfg, { home: root })).skipped, 3, "stored sessions are skipped without --force");
  assert.equal((await reingestSession(store, cfg, `copilot::${GONE}`, { home: root })).from, "live");
  await assert.rejects(reingestSession(store, cfg, "copilot::nope", { home: root }), /not in the archive/);

  // The timeline flags cut results, and the full one comes back from the archive, scrubbed.
  const page = await toolCallsData(store, `copilot::${NEW}`);
  assert.equal(page.total, 4);
  assert.deepEqual(page.calls.map((c) => [c.name, c.truncated]), [["view", true], ["bash", true], ["edit", true], ["bash", false]]);
  const full = await toolCallResult(cfg, `copilot::${NEW}::c1`, { home: root });
  assert.deepEqual(full, { result: "1 failing\nGITHUB_TOKEN=***", isError: false, from: "archive" });
  assert.equal((await toolCallResult(cfg, `copilot::${GONE}::g1`, { home: root })).from, "live");
  assert.equal(await toolCallResult(cfg, `copilot::${NEW}::nope`, { home: root }), null);
  assert.equal(await toolCallResult(cfg, "copilot::nope::c1", { home: root }), null);
});
