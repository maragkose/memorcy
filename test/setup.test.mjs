/**
 * Config file location and per-user setup (plan/feature-packaging-v1.md, TASK-005).
 * setup runs against a temp home and app directory with a fake systemctl.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setup, unitFile } from "../src/ops/setup.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `memorcy-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs config.ts in a fresh process, so its once-only config load sees `env`. */
function inChild(code, env) {
  const r = spawnSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", code], {
    cwd: REPO,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: env.HOME ?? os.tmpdir(), ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("config file: MEM_CONFIG, then the checkout .env, then the user config dir", (t) => {
  const home = tmp(t, "cfg");
  const code = `import { envFilePath } from "./src/core/config.ts"; console.log(envFilePath());`;
  assert.equal(inChild(code, { HOME: home, MEM_CONFIG: "/etc/x.env" }), "/etc/x.env");
  const checkout = path.join(REPO, ".env");
  const expected = fs.existsSync(checkout) ? checkout : path.join(home, "xdg", "memorcy", "memorcy.env");
  assert.equal(inChild(code, { HOME: home, XDG_CONFIG_HOME: path.join(home, "xdg") }), expected);
});

test("config values: inline comments are dropped and quoted values kept whole, as in bash", (t) => {
  const file = path.join(tmp(t, "env"), "memorcy.env");
  fs.writeFileSync(file, ["MEM_EMBED_MODEL=   # default: the bge model", "MEM_OLLAMA_URL='http://h:1/#x' # c", "MEM_SERVE_PORT=7999 # port"].join("\n"));
  const out = inChild(
    `import { loadConfig } from "./src/core/config.ts"; const c = loadConfig(); console.log(JSON.stringify([c.embedding.model, c.ollama.url, process.env.MEM_SERVE_PORT]));`,
    { MEM_CONFIG: file },
  );
  assert.deepEqual(JSON.parse(out), ["Xenova/bge-small-en-v1.5", "http://h:1/#x", "7999"]);
});

test("sync interval: defaults to an hour, saves to the config file, and rejects under 60 s", (t) => {
  const file = path.join(tmp(t, "sync"), "memorcy.env");
  fs.writeFileSync(file, "MEM_SERVE_PORT=7999\n");
  const out = inChild(
    `import { ingestSettings, saveIngestSettings, reloadConfig } from "./src/core/config.ts";
     const before = ingestSettings(reloadConfig()).sessions.intervalMs;
     saveIngestSettings({ sessions: { intervalMs: 300000 } });
     const after = ingestSettings(reloadConfig()).sessions.intervalMs;
     let error = "";
     try { saveIngestSettings({ sessions: { intervalMs: 59000 } }); } catch (e) { error = e.message; }
     console.log(JSON.stringify([before, after, error]));`,
    { MEM_CONFIG: file },
  );
  assert.deepEqual(JSON.parse(out), [3600000, 300000, "sync interval must be at least 60 seconds"]);
  assert.match(fs.readFileSync(file, "utf8"), /^MEM_INGEST_INTERVAL_MS=300000$/m);
});

test("digest interval: defaults to an hour, saves to the config file, and rejects under 60 s", (t) => {
  const file = path.join(tmp(t, "digest"), "memorcy.env");
  fs.writeFileSync(file, "MEM_SERVE_PORT=7999\n");
  const out = inChild(
    `import { ingestSettings, saveIngestSettings, reloadConfig } from "./src/core/config.ts";
     const before = ingestSettings(reloadConfig()).digest.intervalMs;
     saveIngestSettings({ digest: { intervalMs: 900000 } });
     const after = ingestSettings(reloadConfig()).digest.intervalMs;
     let error = "";
     try { saveIngestSettings({ digest: { intervalMs: 1000 } }); } catch (e) { error = e.message; }
     console.log(JSON.stringify([before, after, error]));`,
    { MEM_CONFIG: file },
  );
  assert.deepEqual(JSON.parse(out), [3600000, 900000, "digest interval must be at least 60 seconds"]);
  assert.match(fs.readFileSync(file, "utf8"), /^MEM_MDC_INTERVAL_MS=900000$/m);
});

function fakeApp(t, { postgres = true } = {}) {
  const root = tmp(t, "setup");
  const app = path.join(root, "app");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, ".env.example"), "MEM_PG_PORT=5442\n");
  if (postgres) {
    const bin = path.join(app, "pgsql/usr/lib/postgresql/18/bin");
    const ext = path.join(app, "pgsql/usr/share/postgresql/18/extension");
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(ext, { recursive: true });
    fs.writeFileSync(path.join(bin, "pg_ctl"), "");
    for (const f of ["vector.control", "pg_textsearch.control"]) fs.writeFileSync(path.join(ext, f), "");
  }
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
  fs.writeFileSync(path.join(home, ".cursor/mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "claude" || cmd === "grok") return { status: 1, stdout: "" }; // neither CLI installed
    if (cmd === "loginctl" && args[0] === "show-user") return { status: 0, stdout: "Linger=yes\n" };
    return { status: cmd === "pg_lsclusters" ? 1 : 0, stdout: "" };
  };
  const opts = { home, appDir: app, configPath: path.join(home, ".config/memorcy/memorcy.env"), launcher: ["/opt/bin/memorcy"], mcp: true, service: true, platform: "linux", exec };
  return { home, app, calls, opts };
}

test("setup writes the config, merges the MCP entry, installs the unit, and is idempotent", (t) => {
  const { home, app, calls, opts } = fakeApp(t);
  const first = setup(opts);
  assert.deepEqual(first.map((s) => `${s.step}:${s.status}`), ["config:created", "postgres:kept", "mcp:updated", "service:created"]);
  assert.equal(fs.readFileSync(opts.configPath, "utf8"), "MEM_PG_PORT=5442\n");
  const mcp = JSON.parse(fs.readFileSync(path.join(home, ".cursor/mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers, { other: { command: "x" }, memorcy: { command: "/opt/bin/memorcy", args: ["mcp"] } });
  const unit = fs.readFileSync(path.join(home, ".config/systemd/user/memorcy.service"), "utf8");
  assert.equal(unit, unitFile(app, home));
  assert.match(unit, new RegExp(`ExecStart=${app}/run.sh start`));
  assert.ok(calls.includes("systemctl --user enable --now memorcy.service"));

  fs.appendFileSync(opts.configPath, "MEM_SERVE_PORT=7000\n");
  const second = setup(opts);
  assert.deepEqual(second.map((s) => `${s.step}:${s.status}`), ["config:kept", "postgres:kept", "mcp:kept", "service:kept"]);
  assert.match(fs.readFileSync(opts.configPath, "utf8"), /MEM_SERVE_PORT=7000/, "an existing config is never overwritten");
});

test("setup skips the service when PostgreSQL is missing, and honours --no-mcp", (t) => {
  const { home, calls, opts } = fakeApp(t, { postgres: false });
  const steps = setup({ ...opts, mcp: false, pgBin: path.join(home, "no-postgres") });
  assert.equal(steps.find((s) => s.step === "postgres")?.status, "warn");
  assert.equal(steps.find((s) => s.step === "mcp")?.status, "skipped");
  assert.equal(steps.find((s) => s.step === "service")?.status, "skipped");
  assert.ok(!calls.some((c) => c.startsWith("systemctl --user enable")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".cursor/mcp.json"), "utf8")).mcpServers.memorcy, undefined);
});
