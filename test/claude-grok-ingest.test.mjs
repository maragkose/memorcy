/**
 * Claude Code and Grok CLI adapters, the macOS launchd agent, and the Claude/Grok digest targets.
 * Everything runs on a temp home; nothing reads the real ~/.claude or ~/.grok.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ClaudeAdapter } from "../src/adapters/claude.ts";
import { GrokAdapter } from "../src/adapters/grok.ts";
import { launchdPlist, setup } from "../src/ops/setup.ts";
import { archiveSources } from "../src/archive/sources.ts";

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `memorcy-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const collect = async (it) => {
  const out = [];
  for await (const x of it) out.push(x);
  return out;
};

test("claude adapter: prompts, responses, paired tool calls, title, sidechains skipped", async (t) => {
  const home = tmp(t, "claude");
  const cwd = path.join(home, "dev", "demo");
  fs.mkdirSync(cwd, { recursive: true });
  const dir = path.join(home, ".claude", "projects", "-x");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), jsonl([
    { type: "permission-mode", permissionMode: "default" },
    { type: "user", timestamp: "2026-01-01T00:00:00Z", cwd, message: { content: "fix the build" } },
    { type: "assistant", timestamp: "2026-01-01T00:00:01Z", cwd, message: { content: [{ type: "text", text: "Looking." }] } },
    { type: "assistant", timestamp: "2026-01-01T00:00:02Z", cwd, message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make" } }] } },
    { type: "user", timestamp: "2026-01-01T00:00:03Z", cwd, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "boom", is_error: true }] } },
    { type: "assistant", timestamp: "2026-01-01T00:00:04Z", isSidechain: true, cwd, message: { content: [{ type: "text", text: "sub" }] } },
    { type: "user", timestamp: "2026-01-01T00:00:05Z", cwd, message: { content: "<command-name>/clear</command-name>" } },
    { type: "ai-title", aiTitle: "Fix the build" },
  ]));
  fs.writeFileSync(path.join(dir, "empty.jsonl"), jsonl([{ type: "permission-mode" }]));
  const adapter = new ClaudeAdapter({ sources: { claudeHome: path.join(home, ".claude") } });
  const sessions = await collect(adapter.discover());
  assert.equal(sessions.length, 1, "a transcript with no conversation is not a session");
  assert.equal(sessions[0].sessionId, "s1");
  assert.equal(sessions[0].title, "Fix the build");
  assert.match(sessions[0].project, /dev-demo$/);
  const events = await collect(adapter.read(sessions[0]));
  assert.deepEqual(events.map((e) => e.kind), ["prompt", "response", "tool_call"]);
  assert.equal(events[2].call.name, "Bash");
  assert.equal(events[2].call.isError, true);
  assert.equal(events[2].call.result, "boom");
  assert.deepEqual(events[2].call.ref, { source: "claude", path: "projects/-x/s1.jsonl", line: 5 });
});

test("grok adapter: user_query prompts, paired tool calls with update timestamps, subagent project", async (t) => {
  const home = tmp(t, "grok");
  const grokHome = path.join(home, ".grok");
  const mk = (cwdDir, id, cwd) => {
    const dir = path.join(grokHome, "sessions", encodeURIComponent(cwdDir), id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ info: { id, cwd }, generated_title: `T ${id}`, created_at: "2026-01-01T00:00:00Z" }));
    return dir;
  };
  const cwd = path.join(home, "dev", "demo");
  fs.mkdirSync(cwd, { recursive: true });
  const dir = mk(cwd, "g1", cwd);
  fs.writeFileSync(path.join(dir, "chat_history.jsonl"), jsonl([
    { type: "system", content: "sys" },
    { type: "user", content: [{ type: "text", text: "<user_info>x</user_info>" }] },
    { type: "user", synthetic_reason: "system_reminder", content: [{ type: "text", text: "<user_query>no</user_query>" }] },
    { type: "user", prompt_index: 0, content: [{ type: "text", text: "<user_query>\nrun the tests\n</user_query>" }] },
    { type: "reasoning", summary: [] },
    { type: "assistant", content: "On it.", tool_calls: [{ id: "c1", name: "run_terminal_command", arguments: "{\"command\":\"npm test\"}" }] },
    { type: "tool_result", tool_call_id: "c1", content: "exit: 1\nfail" },
  ]));
  const upd = (u, us) => ({ timestamp_us: us, method: "session/update", params: { update: u } });
  fs.writeFileSync(path.join(dir, "updates.jsonl"), jsonl([
    upd({ sessionUpdate: "user_message_chunk", _meta: { promptIndex: 0 } }, Date.parse("2026-01-01T00:00:10Z") * 1000),
    upd({ sessionUpdate: "tool_call", toolCallId: "c1" }, Date.parse("2026-01-01T00:00:12Z") * 1000),
    upd({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed" }, Date.parse("2026-01-01T00:00:13Z") * 1000),
  ]));
  const wt = path.join(grokHome, "worktrees", "dev-demo", "subagent-9");
  const sub = mk(wt, "g2", wt);
  fs.writeFileSync(path.join(sub, "chat_history.jsonl"), jsonl([{ type: "user", prompt_index: 0, content: [{ type: "text", text: "<user_query>hi</user_query>" }] }]));

  const adapter = new GrokAdapter({ sources: { grokHome, homeDir: home } });
  const sessions = new Map((await collect(adapter.discover())).map((s) => [s.sessionId, s]));
  assert.equal(sessions.size, 2);
  assert.equal(sessions.get("g1").title, "T g1");
  assert.match(sessions.get("g1").project, /dev-demo$/);
  assert.equal(sessions.get("g2").project, `${home.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}-dev-demo`, "a subagent worktree maps to its repo");
  const events = await collect(adapter.read(sessions.get("g1")));
  assert.deepEqual(events.map((e) => [e.kind, e.ts]), [
    ["prompt", "2026-01-01T00:00:10.000Z"],
    ["response", "2026-01-01T00:00:12.000Z"],
    ["tool_call", "2026-01-01T00:00:12.000Z"],
  ]);
  assert.equal(events[0].text, "run the tests");
  assert.deepEqual(events[2].call.args, { command: "npm test" });
  assert.equal(events[2].call.isError, true);
});

test("archive: claude and grok are sources, and a grok session's files share one key", () => {
  const home = "/h";
  const grok = archiveSources(home).find((s) => s.id === "grok");
  assert.ok(grok.include("sessions/%2Fa/s1/chat_history.jsonl"));
  assert.ok(!grok.include("sessions/%2Fa/s1/system_prompt.txt"));
  assert.equal(grok.sessionKey("sessions/%2Fa/s1/updates.jsonl"), "grok::s1");
});

test("launchd plist runs run.sh start and serve, and abandons the process group", () => {
  const plist = launchdPlist("/opt/memorcy", "/Users/me", "/opt/homebrew/opt/postgresql@18/bin");
  assert.match(plist, /<key>Label<\/key><string>com\.memorcy\.agent<\/string>/);
  assert.match(plist, /'\/opt\/memorcy\/run\.sh' start &amp;&amp; '\/opt\/memorcy\/run\.sh' serve/);
  assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/);
  assert.match(plist, /postgresql@18\/bin/);
});

test("setup on macOS writes the launch agent and registers MCP with Claude Code and Grok", (t) => {
  const root = tmp(t, "mac");
  const app = path.join(root, "app");
  const home = path.join(root, "home");
  const ext = path.join(app, "pgsql/usr/share/postgresql/18/extension");
  fs.mkdirSync(path.join(app, "pgsql/usr/lib/postgresql/18/bin"), { recursive: true });
  fs.mkdirSync(ext, { recursive: true });
  fs.writeFileSync(path.join(app, ".env.example"), "MEM_PG_PORT=5442\n");
  fs.writeFileSync(path.join(app, "pgsql/usr/lib/postgresql/18/bin/pg_ctl"), "");
  for (const f of ["vector.control", "pg_textsearch.control"]) fs.writeFileSync(path.join(ext, f), "");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".grok"), { recursive: true });
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    // `get`/`list` find nothing, so both tools get an `add`.
    return { status: cmd === "claude" && args[1] === "get" ? 1 : 0, stdout: "" };
  };
  const steps = setup({ home, appDir: app, configPath: path.join(home, ".config/memorcy/memorcy.env"), launcher: ["/opt/bin/memorcy"], mcp: true, service: true, platform: "darwin", exec });
  const mcp = steps.find((s) => s.step === "mcp");
  assert.equal(mcp.detail, "claude:created, grok:created");
  assert.ok(calls.includes("claude mcp add --scope user memorcy -- /opt/bin/memorcy mcp"));
  assert.ok(calls.includes("grok mcp add memorcy --scope user /opt/bin/memorcy -- mcp"));
  assert.ok(!fs.existsSync(path.join(home, ".cursor")), "no Cursor file when Cursor is not installed");
  assert.ok(fs.existsSync(path.join(home, "Library/LaunchAgents/com.memorcy.agent.plist")));
  assert.ok(calls.some((c) => c.startsWith("launchctl bootstrap gui/")));
  assert.equal(steps.find((s) => s.step === "service").status, "created");
});
