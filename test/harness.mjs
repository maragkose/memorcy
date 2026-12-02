/**
 * Throwaway database servers for tests. Each starts in a temp directory and is
 * stopped, and the directory removed, when the test ends.
 *   MEM_TEST_PG=true       initdb + postgres (PG_BIN, default /usr/lib/postgresql/18/bin)
 *   MEM_TEST_SURREAL=true  surreal start memory (migration source only)
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export const run = promisify(execFile);

async function freePort() {
  const srv = net.createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

/** Spawn a server and stop it (then remove `dir`) when the test ends. */
function serve(t, cmd, args, dir) {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (c) => { output = (output + c).slice(-32_000); });
  child.stderr.on("data", (c) => { output = (output + c).slice(-32_000); });
  const exited = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { child, output: () => output };
}

/** A config fragment for openPgStore. */
export async function startPostgres(t) {
  const bin = process.env.PG_BIN ?? "/usr/lib/postgresql/18/bin";
  const tool = (name) => (existsSync(path.join(bin, name)) ? path.join(bin, name) : name);
  const dir = await mkdtemp(path.join(os.tmpdir(), "memorcy-pg-"));
  await run(tool("initdb"), ["-D", path.join(dir, "data"), "-A", "trust", "-U", "memorcy", "-E", "UTF8", "--no-instructions"]);
  const port = await freePort();
  const srv = serve(t, tool("postgres"), [
    "-D", path.join(dir, "data"), "-k", dir, "-p", String(port),
    "-c", "listen_addresses=", "-c", "shared_preload_libraries=pg_textsearch", "-c", "fsync=off",
  ], dir);
  for (let i = 0; i < 100; i++) {
    assert.equal(srv.child.exitCode, null, srv.output());
    try {
      await run(tool("pg_isready"), ["-h", dir, "-p", String(port)]);
      break;
    } catch { await delay(100); }
  }
  await run(tool("createdb"), ["-h", dir, "-p", String(port), "-U", "memorcy", "contract"]);
  const url = `postgresql://memorcy@/contract?host=${encodeURIComponent(dir)}&port=${port}`;
  return { pg: { url }, embed: "none", ollama: {} };
}

/** An empty in-memory SurrealDB, as a migration source. */
export async function startSurreal(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "memorcy-surreal-"));
  const port = await freePort();
  const pass = randomUUID();
  const srv = serve(t, "surreal", ["start", "--no-banner", "--user", "contract", "--pass", pass, "--bind", `127.0.0.1:${port}`, "memory"], dir);
  let healthy = false;
  for (let i = 0; i < 100 && !healthy; i++) {
    assert.equal(srv.child.exitCode, null, srv.output());
    healthy = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) }).then((r) => r.ok, () => false);
    if (!healthy) await delay(100);
  }
  assert.ok(healthy, srv.output());
  return { url: `ws://127.0.0.1:${port}/rpc`, user: "contract", pass, namespace: "contract", database: "contract", http: `http://127.0.0.1:${port}` };
}
