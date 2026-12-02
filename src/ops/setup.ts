/**
 * Per-user setup (`memorcy setup`), the same for a git checkout and both packages:
 * write the config if missing, check PostgreSQL, register the MCP server with
 * each AI tool installed (Cursor, Claude Code, Grok CLI), and install and start
 * the login service (a systemd user unit on Linux, a launchd agent on macOS).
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
  /** `process.platform`; tests set it. */
  platform?: NodeJS.Platform;
  /** Runs systemctl, loginctl, launchctl, pg_lsclusters, claude, and grok. Tests pass a fake. */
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

export const LAUNCHD_LABEL = "com.memorcy.agent";

/** Homebrew's keg-only `postgresql@18`, on Apple Silicon or Intel. pgvector and pg_textsearch install under the brew prefix. */
function brewPostgres(home: string): { bin: string; ext: string } | undefined {
  for (const prefix of ["/opt/homebrew", "/usr/local", path.join(home, ".homebrew")]) {
    const bin = path.join(prefix, "opt", "postgresql@18", "bin");
    if (fs.existsSync(path.join(bin, "pg_ctl"))) return { bin, ext: path.join(prefix, "share", "postgresql@18", "extension") };
  }
  return undefined;
}

/**
 * A login agent that runs `run.sh start` then `run.sh serve`. run.sh detaches the
 * daemons, so the agent abandons its process group instead of killing it on exit.
 */
export function launchdPlist(appDir: string, home: string, pgBin: string): string {
  const run = path.join(appDir, "run.sh");
  const logs = path.join(home, ".local", "share", "memorcy", "logs");
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const dirs = [path.dirname(process.execPath), "/opt/homebrew/bin", "/opt/homebrew/opt/node@24/bin", "/usr/local/bin", pgBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>${esc(`'${run}' start && '${run}' serve`)}</string>
  </array>
  <key>WorkingDirectory</key><string>${esc(appDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${esc(home)}</string>
    <key>PATH</key><string>${esc([...new Set(dirs)].join(":"))}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${esc(path.join(logs, "launchd.log"))}</string>
  <key>StandardErrorPath</key><string>${esc(path.join(logs, "launchd.log"))}</string>
</dict>
</plist>
`;
}

type Exec = (cmd: string, args: string[]) => { status: number | null; stdout: string };

/**
 * Register the MCP server with every tool that is installed: Cursor (mcp.json), Claude Code
 * and Grok (their own CLIs, which own the file format). With none installed, Cursor's file
 * is written anyway, as before.
 */
function registerMcp(opts: SetupOpts, exec: Exec): SetupStep {
  const [command, ...args] = opts.launcher;
  const done: string[] = [];
  let status: SetupStep["status"] = "kept";
  const note = (name: string, s: SetupStep["status"]) => {
    done.push(`${name}:${s}`);
    if (s === "warn") status = "warn";
    else if (status !== "warn" && (s === "created" || s === "updated")) status = s;
  };
  const has = (dir: string) => fs.existsSync(path.join(opts.home, dir));
  const claude = has(".claude") && exec("claude", ["--version"]).status === 0;
  const grok = has(".grok") && exec("grok", ["--version"]).status === 0;
  const cursor = has(".cursor") || (!claude && !grok);

  if (cursor) {
    const file = path.join(opts.home, ".cursor", "mcp.json");
    let cfg: { mcpServers?: Record<string, unknown> } = {};
    if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.mcpServers = { ...cfg.mcpServers, memorcy: { command, args: [...args, "mcp"] } };
    note("cursor", writeIfChanged(file, JSON.stringify(cfg, null, 2) + "\n"));
  }
  if (claude) {
    if (exec("claude", ["mcp", "get", "memorcy"]).status === 0) note("claude", "kept");
    else note("claude", exec("claude", ["mcp", "add", "--scope", "user", "memorcy", "--", command!, ...args, "mcp"]).status === 0 ? "created" : "warn");
  }
  if (grok) {
    const listed = exec("grok", ["mcp", "list"]).stdout;
    if (/^\s*memorcy\b/m.test(listed)) note("grok", "kept");
    else note("grok", exec("grok", ["mcp", "add", "memorcy", "--scope", "user", command!, "--", ...args, "mcp"]).status === 0 ? "created" : "warn");
  }
  return { step: "mcp", status, detail: done.join(", ") };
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

  const platform = opts.platform ?? process.platform;
  const bundled = path.join(opts.appDir, "pgsql", "usr", "lib", "postgresql", "18", "bin");
  const brew = platform === "darwin" ? brewPostgres(opts.home) : undefined;
  const pgBin = opts.pgBin ?? (fs.existsSync(path.join(bundled, "pg_ctl")) ? bundled : brew?.bin ?? "/usr/lib/postgresql/18/bin");
  const ext = pgBin === bundled
    ? path.join(opts.appDir, "pgsql", "usr", "share", "postgresql", "18", "extension")
    : pgBin === brew?.bin ? brew.ext : PG_EXT;
  const hint = platform === "darwin"
    ? "brew install postgresql@18 pgvector; pg_textsearch has no formula, build it: https://github.com/timescale/pg_textsearch"
    : "pg_textsearch comes from the PostgreSQL apt repository (PGDG)";
  const missing = [
    fs.existsSync(path.join(pgBin, "pg_ctl")) ? "" : "postgresql-18",
    fs.existsSync(path.join(ext, "vector.control")) ? "" : "postgresql-18-pgvector",
    fs.existsSync(path.join(ext, "pg_textsearch.control")) ? "" : "postgresql-18-pg-textsearch",
  ].filter(Boolean);
  const pgOk = missing.length === 0;
  steps.push(pgOk
    ? { step: "postgres", status: "kept", detail: pgBin }
    : { step: "postgres", status: "warn", detail: `missing ${missing.join(", ")}. ${hint}` });
  const clusters = exec("pg_lsclusters", ["--no-header"]);
  if (clusters.status === 0 && clusters.stdout.split("\n").some((l) => /^\S+\s+\S+\s+5432\s+online/.test(l.trim()))) {
    steps.push({ step: "postgres", status: "warn", detail: "a system cluster runs on port 5432. memorcy does not use it. To drop it: sudo pg_dropcluster --stop 18 main" });
  }

  if (!opts.mcp) {
    steps.push({ step: "mcp", status: "skipped", detail: "--no-mcp" });
  } else {
    steps.push(registerMcp(opts, exec));
  }

  if (!opts.service) {
    steps.push({ step: "service", status: "skipped", detail: "--no-service" });
  } else if (!pgOk) {
    steps.push({ step: "service", status: "skipped", detail: "install PostgreSQL first, then run memorcy setup again" });
  } else if (platform === "darwin") {
    const plist = path.join(opts.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    const status = writeIfChanged(plist, launchdPlist(opts.appDir, opts.home, pgBin));
    const domain = `gui/${process.getuid?.() ?? 501}`;
    // bootout first so a changed plist is picked up; it fails harmlessly when the agent is not loaded.
    exec("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`]);
    const started = exec("launchctl", ["bootstrap", domain, plist]).status === 0;
    steps.push(started
      ? { step: "service", status, detail: `starts at login (launchctl print ${domain}/${LAUNCHD_LABEL}; logs in ~/.local/share/memorcy/logs)` }
      : { step: "service", status: "warn", detail: `launchctl bootstrap ${domain} ${plist} failed. Start it with: memorcy service start` });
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
