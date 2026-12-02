/**
 * Standalone CLI for the memory bank (works without any AI tool).
 *
 * Usage:
 *   memorcy init
 *   memorcy backfill --tool cursor|copilot|vscode-copilot|claude|grok
 *   memorcy adapters
 *   memorcy search "postgres schema" [--project <slug>] [--tool shell|read|edit|...]
 *   memorcy resume --project <slug>
 *   memorcy export
 *   memorcy stats
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { BACKLOG_KINDS, BACKLOG_STATUSES, backfillBacklog, claimBacklogItem, createBacklogItem, setBacklogStatus, type BacklogKind, type BacklogStatus } from "../core/backlog.ts";
import { envFilePath, loadConfig, parseSkipPrefixes, SESSION_ADAPTERS } from "../core/config.ts";
import { canonicalRepo } from "../core/repos.ts";
import { getStore, closeStore, EMBED_TABLES, type EmbedTable } from "../store/index.ts";
import { buildTextEmbedder } from "../embed/index.ts";
import { embedPending } from "../embed/worker.ts";
import { getAdapter } from "../adapters/registry.ts";
import { backfill, ingestCommandsOnly } from "../ingest/backfill.ts";
import { syncDocuments, syncFiles } from "../ingest/notes.ts";
import { syncCommits } from "../ingest/git.ts";
import { buildEnrichment, buildEmbedder, buildChat } from "../enrichment/registry.ts";
import { hybridSearch, resume, topPatterns, patternEvidence, type PatternHit } from "../core/queries.ts";
import { computePatterns } from "../patterns/engine.ts";
import { setPatternPref, type PrefState } from "../patterns/prefs.ts";
import { retrieve, ask as ragAsk, citation } from "../rag/index.ts";
import { adapterStatus, doctor, prune, pruneSessions, pruneToolSessions, backup, restore, resolveTopHit, captureBaseline, parseGoldenQueries } from "../ops/maintenance.ts";
import { evaluate, parseLabelledQueries, MRR_GAIN, type SetReport } from "../ops/eval.ts";
import { relatedData } from "../serve/data.ts";
import { DEFAULT_SOURCE, migrateSurrealToPg, verifyCopy, type SurrealSource } from "../store/migrate.ts";
import { exportMdc } from "../export/mdc.ts";
import { archiveCommand, parseAt } from "./archive.ts";
import { reingestDeleted, reingestSession } from "../ingest/reingest.ts";
import { log } from "../core/log.ts";
import { setup } from "../ops/setup.ts";

/** Homebrew's `Cellar/node@24/24.1.0/bin/node` changes on every upgrade; `opt/node@24/bin/node` does not. */
function stableNodePath(p: string): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(p);
  const stable = m ? `${m[1]}/opt/${m[2]}/bin/node` : p;
  return fs.existsSync(stable) ? stable : p;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A query file from `test/` in a checkout, or `share/` in a package, which ships no tests. */
function queryFile(name: string): string {
  const checkout = path.join(REPO_ROOT, "test", name);
  return fs.existsSync(checkout) ? checkout : path.join(REPO_ROOT, "share", name);
}

const SERVICE_ACTIONS = new Set(["start", "stop", "restart", "status", "logs"]);

interface Args {
  _: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): Args {
  const _: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    } else {
      _.push(a);
    }
  }
  return { _, flags };
}

async function main(): Promise<void> {
  const { _, flags } = parseArgs(process.argv.slice(2));
  const cmd = _[0];
  if (!cmd && flags.version) {
    console.log((JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version);
    return;
  }
  if (cmd === "mcp") {
    await import("../mcp/server.ts");
    return;
  }
  if (cmd === "service") {
    const action = _[1] ?? "status";
    if (!SERVICE_ACTIONS.has(action)) throw new Error("usage: memorcy service start|stop|restart|status|logs [db|daemon|serve|all]");
    const r = spawnSync(path.join(REPO_ROOT, "run.sh"), [action, ..._.slice(2)], { stdio: "inherit" });
    process.exitCode = r.status ?? 1;
    return;
  }
  if (cmd === "setup") {
    const ask = async (q: string): Promise<boolean> => {
      if (flags.yes || !process.stdin.isTTY) return true;
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const a = await rl.question(`${q} [Y/n] `);
      rl.close();
      return !/^n/i.test(a.trim());
    };
    const steps = setup({
      home: os.homedir(),
      appDir: REPO_ROOT,
      configPath: envFilePath(),
      // The package wrappers set this to their stable path (/usr/bin/memorcy, ~/.local/bin/memorcy).
      launcher: process.env.MEMORCY_LAUNCHER ? [process.env.MEMORCY_LAUNCHER] : [stableNodePath(process.execPath), ...process.execArgv, fileURLToPath(import.meta.url)],
      mcp: !flags["no-mcp"] && (await ask("Register the memorcy MCP server with the AI tools found (Cursor, Claude Code, Grok)?")),
      service: !flags["no-service"] && (await ask("Start memorcy at login (launchd agent on macOS, systemd user service on Linux)?")),
      xdgConfigHome: process.env.XDG_CONFIG_HOME || undefined,
    });
    for (const s of steps) console.log(`${s.step.padEnd(9)} ${s.status.padEnd(8)} ${s.detail}`);
    if (steps.some((s) => s.step === "postgres" && s.detail.startsWith("missing"))) process.exitCode = 1;
    return;
  }
  const cfg = loadConfig();

  switch (cmd) {
    case "init": {
      await getStore(cfg);
      console.log("schema initialized");
      break;
    }
    case "backfill": {
      const toolId = flags.tool ?? "cursor";
      const adapter = getAdapter(cfg, toolId);
      if (!adapter) throw new Error(`unknown adapter: ${toolId} (known: ${SESSION_ADAPTERS.join(", ")})`);
      if (!cfg.ingest.sources.includes(toolId)) console.log(`${toolId} is off in MEM_INGEST_SOURCES; running it once`);
      const store = await getStore(cfg);
      if (flags["commands-only"] === "true") {
        const stats = await ingestCommandsOnly(store, adapter);
        console.log(`commands: ${stats.commands} across ${stats.sessions} sessions`);
        break;
      }
      const provider = flags["no-enrich"] ? undefined : buildEnrichment(cfg);
      const stats = await backfill(store, cfg, adapter, provider);
      console.log(`backfill: ${stats.sessions} sessions, ${stats.events} events`);
      break;
    }
    case "embed": {
      const embedder = buildTextEmbedder(cfg);
      if (!embedder) throw new Error("embeddings are off (MEM_EMBED=none)");
      const table = flags.table as EmbedTable | undefined;
      if (table && !EMBED_TABLES.includes(table)) throw new Error(`unknown table: ${table} (known: ${EMBED_TABLES.join(", ")})`);
      const store = await getStore(cfg);
      const started = Date.now();
      let done = 0;
      const r = await embedPending(store, embedder, {
        tables: table ? [table] : undefined,
        limit: flags.limit ? Number(flags.limit) : undefined,
        onBatch: (b) => {
          done += b.embedded;
          const rate = done / Math.max(1, (Date.now() - started) / 1000);
          process.stdout.write(`\r${b.table.padEnd(14)} ${String(done).padStart(7)} computed  ${rate.toFixed(1)}/s   `);
        },
      });
      console.log(`\n${r.embedded} computed, ${r.reused} reused in ${((Date.now() - started) / 1000).toFixed(0)}s${r.more ? " (stopped at --limit)" : ""}`);
      if (r.pruned) console.log(`dropped ${r.pruned.orphans} orphaned and ${r.pruned.otherModels} old-model vectors`);
      for (const c of await store.embeddings.coverage()) console.log(`${c.table.padEnd(14)} ${String(c.embedded).padStart(7)} of ${c.rows}`);
      break;
    }
    case "optimize": {
      const store = await getStore(cfg);
      const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
      for (const r of await store.maintenance.rebuildTextIndexes()) console.log(`${r.index}: ${mb(r.before)} -> ${mb(r.after)} in ${r.seconds.toFixed(1)}s`);
      break;
    }
    case "reingest": {
      const store = await getStore(cfg);
      if (flags.deleted === "true") {
        const r = await reingestDeleted(store, cfg, { force: flags.force === "true" });
        for (const d of r.done) console.log(`${d.key}: ${d.events} events from ${d.files} archived file(s)`);
        for (const f of r.failed) console.log(`${f.key}: failed: ${f.error}`);
        console.log(`reingest --deleted: ${r.done.length} ingested, ${r.skipped} already stored (--force to redo), ${r.failed.length} failed`);
        break;
      }
      const key = flags.session ?? _[1];
      if (!key) throw new Error("usage: memorcy reingest --session <tool>::<id> [--at <time>] | --deleted [--force]");
      const tool = key.split("::")[0]!;
      if (!cfg.ingest.sources.includes(tool)) console.log(`${tool} is off in MEM_INGEST_SOURCES; running it once`);
      const r = await reingestSession(store, cfg, key, { at: parseAt(flags.at) });
      console.log(`${r.key}: ${r.events} events from ${r.from === "live" ? "the live files" : `${r.files} archived file(s)`}`);
      break;
    }
    case "notes": {
      const store = await getStore(cfg);
      if (!cfg.notes.enabled) {
        console.log("notes indexing disabled (MEM_NOTES=false)");
        break;
      }
      const stats = await syncDocuments(store, cfg);
      console.log(`notes: ${stats.updated}/${stats.scanned} documents indexed (roots: ${cfg.notes.roots.join(", ")})`);
      break;
    }
    case "files": {
      const store = await getStore(cfg);
      if (!cfg.files.enabled) {
        console.log("files indexing disabled (MEM_FILES=false)");
        break;
      }
      const stats = await syncFiles(store, cfg);
      console.log(`files: ${stats.updated}/${stats.scanned} documents indexed (roots: ${cfg.files.roots.join(", ")})`);
      break;
    }
    case "patterns": {
      const store = await getStore(cfg);
      const stats = await computePatterns(store, cfg);
      console.log(`patterns: ${stats.written} written, ${stats.pruned} below min score`);
      break;
    }
    case "profile": {
      const store = await getStore(cfg);
      const sub = _[1];
      const includeMuted = flags.all === "true" || sub === "muted";
      const list = await topPatterns(store, {
        limit: Number(flags.limit ?? 50),
        kind: flags.kind,
        project: flags.project,
        includeMuted,
        fillGlobal: Boolean(flags.project),
      });
      const resolve = (raw: string | undefined): string => {
        if (!raw) throw new Error("pattern key or listing index required");
        if (/^\d+$/.test(raw)) {
          const i = Number(raw) - 1;
          const hit = list[i];
          if (!hit) throw new Error(`no pattern at index ${raw} (listing has ${list.length})`);
          return hit.key;
        }
        return raw;
      };
      if (sub === "pin" || sub === "mute" || sub === "unpin") {
        const key = resolve(_[2] ?? flags.key);
        const state: PrefState = sub === "unpin" ? "default" : sub;
        await setPatternPref(store, key, state);
        const done = sub === "unpin" ? "unpinned" : sub === "pin" ? "pinned" : "muted";
        console.log(`${done} ${key}`);
        break;
      }
      if (flags.why) {
        const key = resolve(flags.why);
        const ev = await patternEvidence(store, key);
        console.log(JSON.stringify(ev, null, 2));
        break;
      }
      if (list.length === 0) {
        console.log(includeMuted ? "no patterns" : "no patterns yet (run: memorcy patterns)");
        break;
      }
      list.forEach((p: PatternHit, i: number) => {
        const mark = p.pinned ? "★ " : p.muted ? "muted " : "";
        const text = p.action ?? p.label;
        console.log(
          `[${i + 1}] ${mark}${p.symbol ?? "→"} ${text}  [${p.support}]  (${p.kind}, score ${Number(p.score).toFixed(2)}, key ${p.key})`,
        );
      });
      break;
    }
    case "git": {
      const store = await getStore(cfg);
      if (!cfg.git.enabled) {
        console.log("git indexing disabled (MEM_GIT=false)");
        break;
      }
      const stats = await syncCommits(store, cfg);
      console.log(`git: ${stats.commits} commit(s) across ${stats.repos} repo(s)`);
      break;
    }
    case "search": {
      const query = _.slice(1).join(" ") || flags.query || "";
      const store = await getStore(cfg);
      const hits = await hybridSearch(store, query, { project: flags.project, tool: flags.tool, limit: Number(flags.limit ?? 20) }, buildEmbedder(cfg));
      console.log(JSON.stringify(hits, null, 2));
      break;
    }
    case "resume": {
      if (!flags.project) throw new Error("--project required");
      const store = await getStore(cfg);
      const briefing = await resume(store, flags.project);
      console.log(JSON.stringify(briefing, null, 2));
      break;
    }
    case "recall": {
      const query = _.slice(1).join(" ") || flags.query || "";
      if (!query) throw new Error("usage: memorcy recall <query>");
      const store = await getStore(cfg);
      const sources = await retrieve(
        store,
        query,
        { project: flags.project, limit: Number(flags.limit ?? 6) },
        buildEmbedder(cfg),
      );
      if (sources.length === 0) { console.log("no matches"); break; }
      for (const s of sources) {
        console.log(citation(s));
        console.log(`    ${s.snippet}\n`);
      }
      break;
    }
    case "ask": {
      const query = _.slice(1).join(" ") || flags.query || "";
      if (!query) throw new Error("usage: memorcy ask <question>");
      const store = await getStore(cfg);
      const embed = buildEmbedder(cfg);
      const chat = buildChat(cfg);
      if (!chat) {
        // No LLM configured: degrade to recall (retrieval with citations).
        const sources = await retrieve(store, query, { project: flags.project, limit: Number(flags.limit ?? 6) }, embed);
        console.log("(no LLM configured — set MEM_ENRICH=ollama to get answers; showing recalled context)\n");
        for (const s of sources) { console.log(citation(s)); console.log(`    ${s.snippet}\n`); }
        break;
      }
      const { answer, sources } = await ragAsk(store, query, chat, { project: flags.project, limit: Number(flags.limit ?? 6) }, embed);
      console.log(answer + "\n");
      console.log("Sources:");
      for (const s of sources) console.log(citation(s));
      break;
    }
    case "export": {
      const store = await getStore(cfg);
      const target = await exportMdc(store, cfg);
      console.log(`digest written to ${target}`);
      break;
    }
    case "adapters": {
      const store = await getStore(cfg);
      for (const a of await adapterStatus(store, cfg)) console.log(`${a.id.padEnd(16)}${a.state.padEnd(6)}${a.sessions} sessions`);
      break;
    }
    case "stats": {
      const store = await getStore(cfg);
      const counts = await store.views.counts(["session", "prompt", "decision", "file", "document", "commit"]);
      console.log(JSON.stringify(Object.entries(counts).map(([tb, n]) => ({ n, tb })), null, 2));
      break;
    }
    case "pin":
    case "unpin": {
      const query = _.slice(1).join(" ") || flags.query || "";
      if (!query) throw new Error(`usage: memorcy ${cmd} <query>`);
      const store = await getStore(cfg);
      const hit = await resolveTopHit(store, query);
      if (!hit) { console.log("no match"); break; }
      await store.maintenance.setPinned(hit.ref, cmd === "pin");
      console.log(`${cmd === "pin" ? "pinned" : "unpinned"} ${hit.type}: ${hit.title}`);
      break;
    }
    case "tag": {
      const tag = _[1];
      const query = _.slice(2).join(" ") || flags.query || "";
      if (!tag || !query) throw new Error("usage: memorcy tag <tag> <query>");
      const store = await getStore(cfg);
      const hit = await resolveTopHit(store, query);
      if (!hit) { console.log("no match"); break; }
      await store.maintenance.addTags(hit.ref, [tag]);
      console.log(`tagged ${hit.type} '#${tag}': ${hit.title}`);
      break;
    }
    case "pins": {
      const store = await getStore(cfg);
      console.log(JSON.stringify(await store.maintenance.pinned(), null, 2));
      break;
    }
    case "related": {
      const query = _.slice(1).join(" ") || flags.query || "";
      if (!query) throw new Error("usage: memorcy related <query>");
      const store = await getStore(cfg);
      const hit = await resolveTopHit(store, query);
      if (!hit) { console.log("no match"); break; }
      if (hit.type !== "session") { console.log(`top match is a ${hit.type}; related is session-only for now`); break; }
      const r = await relatedData(store, hit.id);
      console.log(JSON.stringify({ for: hit.title, ...r }, null, 2));
      break;
    }
    case "doctor": {
      const store = await getStore(cfg);
      console.log(JSON.stringify(await doctor(store, cfg), null, 2));
      break;
    }
    case "prune": {
      const store = await getStore(cfg);
      const r = await prune(store);
      console.log(`pruned ${r.removedDocuments} missing document(s)`);
      break;
    }
    case "prune-sessions": {
      if (flags.tool) {
        if (!(SESSION_ADAPTERS as readonly string[]).includes(flags.tool)) {
          throw new Error(`unknown adapter: ${flags.tool} (known: ${SESSION_ADAPTERS.join(", ")})`);
        }
        const r = await pruneToolSessions(await getStore(cfg), flags.tool);
        console.log(`pruned ${r.sessions} ${flags.tool} session(s), ${r.files} unreferenced file(s)`);
        break;
      }
      const prefixes = flags.prefix
        ? parseSkipPrefixes(flags.prefix, { strict: true })
        : cfg.cursor.skipPrefixes;
      if (prefixes.length === 0) {
        console.log("no skip prefixes configured (MEM_CURSOR_SKIP_PREFIXES)");
        break;
      }
      const store = await getStore(cfg);
      const r = await pruneSessions(store, prefixes);
      console.log(
        `pruned ${r.sessions} session(s), ${r.projects} project(s), ${r.files} unreferenced file(s) for ${r.prefixes.join(", ")}`,
      );
      break;
    }
    case "backlog": {
      const store = await getStore(cfg);
      const sub = _[1] ?? "list";
      if (sub === "backfill") {
        const r = await backfillBacklog(store, { skip: cfg.backlog.skip });
        console.log(
          `removed ${r.removedTasks} scraped task(s), indexed ${r.documents} document(s), `
          + `removed ${r.removedStale} stale row(s), kept ${r.keptMissing} claimed row(s) with a missing file`,
        );
        break;
      }
      if (sub === "claim") {
        if (flags.kind && !BACKLOG_KINDS.includes(flags.kind as BacklogKind)) throw new Error(`unknown kind ${flags.kind}`);
        const item = await claimBacklogItem(store, {
          agent: flags.agent ?? "",
          topic: flags.project ? canonicalRepo(flags.project) : undefined,
          kind: flags.kind as BacklogKind | undefined,
        });
        console.log(item ? JSON.stringify(item, null, 2) : "no open item");
        break;
      }
      if (sub === "status") {
        if (!flags.id || !flags.status) throw new Error("usage: memorcy backlog status --id <id> --status <status> --agent <name>");
        if (!BACKLOG_STATUSES.includes(flags.status as BacklogStatus)) throw new Error(`unknown status ${flags.status}`);
        const item = await setBacklogStatus(store, flags.id, flags.status as BacklogStatus, flags.agent ?? "");
        console.log(JSON.stringify(item, null, 2));
        break;
      }
      if (sub === "add") {
        if (!flags.text || !flags.kind) throw new Error("usage: memorcy backlog add --text <text> --kind <kind> --agent <name> [--project <slug>]");
        if (!BACKLOG_KINDS.includes(flags.kind as BacklogKind)) throw new Error(`unknown kind ${flags.kind}`);
        const item = await createBacklogItem(store, {
          text: flags.text,
          kind: flags.kind as BacklogKind,
          project: flags.project,
          agent: flags.agent ?? "",
        });
        console.log(JSON.stringify(item, null, 2));
        break;
      }
      throw new Error("usage: memorcy backlog backfill | claim | status | add");
    }
    case "eval": {
      const embed = buildEmbedder(cfg);
      if (!embed) throw new Error("embeddings are off (MEM_EMBED=none)");
      const load = (flag: string | undefined, file: string) => parseLabelledQueries(fs.readFileSync(flag ?? queryFile(file), "utf8"));
      const r = await evaluate(await getStore(cfg), load(flags.reworded, "paraphrase-queries.tsv"), load(flags.keyword, "keyword-queries.tsv"), embed);
      const pct = (x: number) => `${(x * 100).toFixed(0)}%`.padStart(4);
      const points = (s: SetReport) => Math.round((s.hybrid.recall - s.bm25.recall) * 100);
      console.log("                     recall@10   MRR");
      for (const [name, s] of [["reworded", r.reworded], ["keyword", r.keyword]] as const) {
        console.log(`${s.queries} ${name} queries`);
        console.log(`  bm25                ${pct(s.bm25.recall)}       ${s.bm25.mrr.toFixed(2)}`);
        console.log(`  hybrid              ${pct(s.hybrid.recall)}       ${s.hybrid.mrr.toFixed(2)}`);
      }
      const mrrGain = r.reworded.hybrid.mrr - r.reworded.bm25.mrr;
      console.log(`reworded recall change: ${points(r.reworded) >= 0 ? "+" : ""}${points(r.reworded)} points (needs 0 or more)`);
      console.log(`reworded MRR gain: ${mrrGain >= 0 ? "+" : ""}${mrrGain.toFixed(2)} (needs +${MRR_GAIN.toFixed(2)})`);
      console.log(`keyword recall change: ${points(r.keyword) >= 0 ? "+" : ""}${points(r.keyword)} points (needs 0 or more)`);
      for (const [name, s] of [["reworded", r.reworded], ["keyword", r.keyword]] as const) {
        if (s.misses.length) console.log(`hybrid missed (${name}):\n${s.misses.map((q) => `  ${q}`).join("\n")}`);
      }
      console.log(`REQ-004: ${r.pass ? "pass" : "fail"}`);
      if (!r.pass) process.exitCode = 1;
      break;
    }
    case "baseline": {
      const queriesFile = flags.queries ?? queryFile("golden-queries.txt");
      const queries = parseGoldenQueries(fs.readFileSync(queriesFile, "utf8"));
      const store = await getStore(cfg);
      const snap = await captureBaseline(store, queries, Number(flags.limit ?? 10));
      const out = flags.out ?? path.join(cfg.dataDir, `baseline-${snap.store}-${snap.captured_at.replace(/[:.]/g, "-")}.json`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify(snap, null, 2) + "\n");
      console.log(`baseline: ${queries.length} queries, ${Object.keys(snap.counts).length} tables -> ${out}`);
      break;
    }
    case "migrate": {
      if (flags.from !== "surreal") throw new Error("usage: memorcy migrate --from surreal [--url u] [--ns n] [--db d] [--user u] [--pass p] [--force | --verify]");
      const source: SurrealSource = {
        url: flags.url ?? DEFAULT_SOURCE.url,
        user: flags.user ?? DEFAULT_SOURCE.user,
        pass: flags.pass ?? DEFAULT_SOURCE.pass,
        namespace: flags.ns ?? DEFAULT_SOURCE.namespace,
        database: flags.db ?? DEFAULT_SOURCE.database,
      };
      if (flags.verify === "true") {
        const checks = await verifyCopy(source, cfg);
        for (const c of checks) {
          console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}: expected ${c.expected}, got ${c.actual}`);
          for (const e of c.examples ?? []) console.log(`       ${e}`);
        }
        if (checks.some((c) => !c.ok)) process.exitCode = 1;
        break;
      }
      const report = await migrateSurrealToPg(source, cfg, { force: flags.force === "true" });
      for (const [t, r] of Object.entries(report.tables)) {
        console.log(`${t.padEnd(14)} ${String(r.written).padStart(7)} written of ${r.read} read`);
      }
      console.log(`embeddings     ${String(report.embeddings).padStart(7)}`);
      console.log(`migrated in ${report.seconds}s; check with the same flags plus --verify`);
      break;
    }
    case "backup": {
      const store = await getStore(cfg);
      const target = await backup(store, cfg, flags.out);
      console.log(`backup written to ${target}`);
      break;
    }
    case "restore": {
      const file = flags.file ?? _[1];
      if (!file) throw new Error("usage: memorcy restore --file <dump>");
      const store = await getStore(cfg);
      await restore(store, file);
      console.log(`restored from ${file}`);
      break;
    }
    case "archive":
      await archiveCommand(cfg, _[1], _.slice(2), flags);
      break;
    default:
      console.log(
        [
          "memorcy <command>",
          "  --version                 print the version",
          "  service start|stop|restart|status|logs [db|daemon|serve|all]",
          "                            manage the database, daemon, and web UI (run.sh)",
          "  mcp                       run the MCP server on stdio (for Cursor, Claude Code, Grok)",
          "  setup [--yes] [--no-mcp] [--no-service]",
          "                            per-user setup: config, MCP entry, login service",
          "  init                      initialize schema",
          "  backfill --tool cursor    ingest existing sessions",
          "  backfill --commands-only  fill ran edges without resetting enrichment",
          "  reingest --session <key> [--at <time>]  re-read one session (live files, else the archive)",
          "  reingest --deleted [--force]            ingest sessions deleted at the source from the archive",
          "  optimize                  rebuild the full-text indexes (the daemon does it daily)",
          "  notes                     index the notes vault (MEM_NOTES_ROOTS)",
          "  files                     index the home-wide file corpus (MEM_FILES_ROOTS)",
          "  git                       index commits from local git repos",
          "  embed [--table t] [--limit n]",
          "                            compute missing embeddings now (the daemon also does this)",
          "  patterns                  recompute ways-of-working patterns",
          "  profile [--kind k] [--project p] [--all]",
          "                            list inferred patterns ([n] index for pin/mute)",
          "  profile pin|mute|unpin <key|#>",
          "  profile --why <key|#>     evidence behind a pattern",
          "  profile muted             list muted keys",
          "  search <query>            search the memory bank (--project, --tool shell|read|edit|...)",
          "  recall <query>            retrieve cited context (no LLM)",
          "  ask <question>            answer from memory with citations (needs MEM_ENRICH=ollama)",
          "  resume --project <slug>   cold-start briefing",
          "  export                    write the always-apply .mdc digest",
          "  stats                     node counts",
          "  pin/unpin <query>         (un)pin the best-matching item",
          "  tag <tag> <query>         tag the best-matching item",
          "  pins                      list pinned items",
          "  related <query>           sessions/files/notes related to the best match",
          "  doctor                    health snapshot",
          "  prune                     drop docs whose file is gone",
          "  prune-sessions [--prefix a,b]",
          "                            drop sessions whose project slug matches",
          "                            MEM_CURSOR_SKIP_PREFIXES (or --prefix)",
          "  backlog backfill          backlog rows for plan RFC proposal spec and idea files",
          "  backlog claim --agent <name> [--project slug] [--kind k]",
          "  backlog status --id <id> --status <s> --agent <name>",
          "  backlog add --text <text> --kind <k> --agent <name> [--project slug]",
          "  baseline [--out <file>] [--queries <file>]",
          "                            snapshot counts and golden-query results",
          "  eval [--reworded <tsv>] [--keyword <tsv>]",
          "                            search quality of BM25 against hybrid (REQ-004)",
          "  migrate --from surreal [--url u] [--ns n] [--db d] [--user u] [--pass p] [--force]",
          "                            copy a running SurrealDB into Postgres (MEM_PG_URL)",
          "  migrate --from surreal ... --verify",
          "                            compare row counts and curated fields",
          "  backup [--out <file>]     dump the database",
          "  restore --file <dump>     import a backup",
          "  archive now|list|status|session|restore|cat|verify|prune|reindex|sources",
          "                            raw session archive (memorcy archive for details)",
        ].join("\n"),
      );
  }

  await closeStore();
}

main().catch((err) => {
  log.error("cli fatal", err);
  process.exit(1);
});
