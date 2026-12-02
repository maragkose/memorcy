/**
 * Per-user setup (`memorcy setup`), the same for a git checkout and both packages:
 * write the config if missing, check PostgreSQL, register the MCP server with
 * Cursor, and install and start the systemd user service.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SetupOpts {
  home: string;
  /** App directory: the checkout, `/usr/lib/memorcy`, or `~/.local/opt/memorcy/<version>`. */
  appDir: string;
  configPath: string;
  /** Command that runs the CLI, used for the MCP entry: `["/usr/bin/memorcy"]` or `[node, cli.js]`. */
  launcher: string[];
  mcp: boolean;
  service: boolean;
  xdgConfigHome?: string;
  pgBin?: string;
  /** Runs systemctl, loginctl, and pg_lsclusters. Tests pass a fake. */
  exec?: (cmd: string, args: string[]) => { status: number | null; stdout: string };
}

export interface SetupStep {
  step: "config" | "postgres" | "mcp" | "service";
  status: "created" | "updated" | "kept" | "skipped" | "warn";
  detail: string;
}

/** A `.deb` installs this unit, so setup only enables it. */
export const PACKAGED_UNIT = "/usr/lib/systemd/user/memorcy.service";
const PG_EXT = "/usr/share/postgresql/18/extension";

const defaultExec = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "" };
};

function exampleConfig(appDir: string): string {
  const checkout = path.join(appDir, ".env.example");
  return fs.existsSync(checkout) ? checkout : path.join(appDir, "share", "memorcy.env.example");
}

function writeIfChanged(file: string, text: string): "created" | "updated" | "kept" {
  const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  if (old === text) return "kept";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return old === undefined ? "created" : "updated";
}

export function unitFile(appDir: string, home: string): string {
  const run = path.join(appDir, "run.sh");
  return `[Unit]
Description=memorcy (database, daemon, web UI)
After=network.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=${appDir}
Environment=HOME=${home}
Environment=PATH=${home}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=${run} start
ExecStart=${run} serve
ExecStop=${run} stop
TimeoutStartSec=90

[Install]
WantedBy=default.target
`;
}

export function setup(opts: SetupOpts): SetupStep[] {
  const exec = opts.exec ?? defaultExec;
  const steps: SetupStep[] = [];

  if (fs.existsSync(opts.configPath)) {
    steps.push({ step: "config", status: "kept", detail: opts.configPath });
  } else {
    fs.mkdirSync(path.dirname(opts.configPath), { recursive: true });
    fs.copyFileSync(exampleConfig(opts.appDir), opts.configPath);
    steps.push({ step: "config", status: "created", detail: opts.configPath });
  }

  const bundled = path.join(opts.appDir, "pgsql", "usr", "lib", "postgresql", "18", "bin");
  const pgBin = opts.pgBin ?? (fs.existsSync(path.join(bundled, "pg_ctl")) ? bundled : "/usr/lib/postgresql/18/bin");
  const ext = pgBin === bundled ? path.join(opts.appDir, "pgsql", "usr", "share", "postgresql", "18", "extension") : PG_EXT;
  const missing = [
    fs.existsSync(path.join(pgBin, "pg_ctl")) ? "" : "postgresql-18",
    fs.existsSync(path.join(ext, "vector.control")) ? "" : "postgresql-18-pgvector",
    fs.existsSync(path.join(ext, "pg_textsearch.control")) ? "" : "postgresql-18-pg-textsearch",
  ].filter(Boolean);
  const pgOk = missing.length === 0;
  steps.push(pgOk
    ? { step: "postgres", status: "kept", detail: pgBin }
    : { step: "postgres", status: "warn", detail: `missing ${missing.join(", ")}. pg_textsearch comes from the PostgreSQL apt repository (PGDG)` });
  const clusters = exec("pg_lsclusters", ["--no-header"]);
  if (clusters.status === 0 && clusters.stdout.split("\n").some((l) => /^\S+\s+\S+\s+5432\s+online/.test(l.trim()))) {
    steps.push({ step: "postgres", status: "warn", detail: "a system cluster runs on port 5432. memorcy does not use it. To drop it: sudo pg_dropcluster --stop 18 main" });
  }

  if (!opts.mcp) {
    steps.push({ step: "mcp", status: "skipped", detail: "--no-mcp" });
  } else {
    const file = path.join(opts.home, ".cursor", "mcp.json");
    let cfg: { mcpServers?: Record<string, unknown> } = {};
    if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    const [command, ...args] = opts.launcher;
    cfg.mcpServers = { ...cfg.mcpServers, memorcy: { command, args: [...args, "mcp"] } };
    steps.push({ step: "mcp", status: writeIfChanged(file, JSON.stringify(cfg, null, 2) + "\n"), detail: file });
  }

  if (!opts.service) {
    steps.push({ step: "service", status: "skipped", detail: "--no-service" });
  } else if (!pgOk) {
    steps.push({ step: "service", status: "skipped", detail: "install PostgreSQL first, then run memorcy setup again" });
  } else if (exec("systemctl", ["--user", "--version"]).status !== 0) {
    steps.push({ step: "service", status: "skipped", detail: "systemctl not found. Start it with: memorcy service start" });
  } else {
    const unit = path.join(opts.xdgConfigHome ?? path.join(opts.home, ".config"), "systemd", "user", "memorcy.service");
    // A user unit overrides the packaged one, so only a checkout or a .run writes one.
    const status = fs.existsSync(PACKAGED_UNIT) && opts.appDir === "/usr/lib/memorcy" ? "kept" : writeIfChanged(unit, unitFile(opts.appDir, opts.home));
    exec("systemctl", ["--user", "daemon-reload"]);
    const started = exec("systemctl", ["--user", "enable", "--now", "memorcy.service"]).status === 0;
    steps.push(started
      ? { step: "service", status, detail: "starts at login (systemctl --user status memorcy)" }
      : { step: "service", status: "warn", detail: "systemctl --user enable --now memorcy.service failed" });
    const linger = exec("loginctl", ["show-user", os.userInfo().username, "-p", "Linger"]).stdout.includes("Linger=yes")
      || exec("loginctl", ["enable-linger"]).status === 0;
    if (started && !linger) steps.push({ step: "service", status: "warn", detail: "starts at login only. To start at boot: sudo loginctl enable-linger $USER" });
  }
  return steps;
}
