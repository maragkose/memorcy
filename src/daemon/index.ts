/**
 * memory-daemon: long-running process.
 *  - applies schema
 *  - starts the enrichment subscriber and sweeps raw sessions on each tick
 *  - starts live source capture (watch) for each adapter that supports it
 *
 * Run: npm run dev:daemon   (or `npm run daemon` after build)
 */
import fs from "node:fs";
import path from "node:path";
import { digestEnabled, loadConfig, reloadConfig } from "../core/config.ts";
import { openStore } from "../store/index.ts";
import { buildAdapters } from "../adapters/registry.ts";
import { buildEnrichment } from "../enrichment/registry.ts";
import { buildTextEmbedder } from "../embed/index.ts";
import { embedPending } from "../embed/worker.ts";
import { startEnrichmentSubscriber } from "../ingest/live.ts";
import { syncChanged } from "../ingest/backfill.ts";
import { syncDocuments, syncFiles } from "../ingest/notes.ts";
import { syncCommits } from "../ingest/git.ts";
import { computePatterns } from "../patterns/engine.ts";
import { NotesSource } from "../adapters/notes.ts";
import { GitSource } from "../adapters/git.ts";
import { exportMdc } from "../export/mdc.ts";
import { backfillBacklog } from "../core/backlog.ts";
import { prune } from "../ops/maintenance.ts";
import { prune as pruneArchive, snapshotNow } from "../archive/index.ts";
import { log } from "../core/log.ts";
import { MaintenanceJobs } from "./jobs.ts";

// A third-party parser (pdf.js inside pdf-parse) can leave a rejected promise nobody awaits when it
// meets a malformed file. Node would end the daemon on it; one bad file must not.
process.on("unhandledRejection", (reason) => {
  log.warn("unhandled rejection (ignored)", reason instanceof Error ? reason.message : String(reason).slice(0, 300));
});

async function main(): Promise<void> {
  const cfg = loadConfig();
  const store = await openStore(cfg);

  const provider = buildEnrichment(cfg);
  const embedder = buildTextEmbedder(cfg);
  const enricher = await startEnrichmentSubscriber(store, cfg, provider);
  const jobs = new MaintenanceJobs();

  let lastExportAt = 0;
  const exportSafe = () => {
    lastExportAt = Date.now();
    return exportMdc(store, cfg).catch((e) => log.warn("mdc export failed", e));
  };

  // Incremental ingest: poll sources for new/changed sessions, enrich inline,
  // and refresh the digest whenever something changed. No manual backfill.
  const gitSrc = cfg.git.enabled ? new GitSource(cfg) : undefined;
  let syncing = false;
  let lastSyncAt = 0;
  let lastFilesAt = 0;
  const syncOnce = async () => {
    if (syncing) return; // skip overlapping ticks
    syncing = true;
    try {
      const live = reloadConfig();
      const syncDue = Date.now() - lastSyncAt >= live.ingest.intervalMs;
      const filesDue = live.files.enabled && live.files.intervalMs > 0
        && Date.now() - lastFilesAt >= live.files.intervalMs;
      if (!syncDue && !filesDue) return;
      let updated = 0;
      if (syncDue) {
        lastSyncAt = Date.now();
        for (const adapter of buildAdapters(live).values()) {
          const s = await syncChanged(store, live, adapter, provider).catch((e) => {
            log.warn(`sync failed for ${adapter.id}`, e);
            return { updated: 0, scanned: 0, events: 0 };
          });
          updated += s.updated;
        }
        // Deliberate notes vaults (Layer 1). Small trees, same cadence as sessions.
        if (live.notes.enabled) {
          const notes = new NotesSource(live, "notes");
          await syncDocuments(store, live, notes).catch((e) => log.warn("notes sync failed", e));
        }
        // Git commits (searchable; linked to files/projects).
        if (gitSrc) {
          await syncCommits(store, cfg, gitSrc).catch((e) => log.warn("git sync failed", e));
        }
      }
      // Favor bounded peak memory over session latency during a large file walk.
      if (filesDue) {
        lastFilesAt = Date.now();
        await syncFiles(store, live, new NotesSource(live, "files"))
          .catch((e) => log.warn("files sync failed", e));
        // A moved repo shows up as new paths on this walk. Drop the old
        // document rows, then re-key backlog rows so claims follow the move.
        await prune(store)
          .then((r) => backfillBacklog(store, { skip: live.backlog.skip }).then((b) => {
            if (r.removedDocuments || b.removedStale) {
              log.info(`backlog: pruned ${r.removedDocuments} document(s), removed ${b.removedStale} stale row(s)`);
            }
          }))
          .catch((e) => log.warn("backlog refresh failed", e));
      }
      if (updated > 0 && digestEnabled(cfg)) await exportSafe();
      void enricher.sweep();
      void embedJob();
    } finally {
      syncing = false;
    }
  };

  // Embeddings trail ingest in one-minute slices, so a long backfill never holds
  // up sync; a slice that ends with work left queues the next one.
  let stopping = false;
  const embedAbort = new AbortController();
  let embedRetry: NodeJS.Timeout | undefined;
  const embedJob = (): Promise<void> => {
    if (!embedder || stopping) return Promise.resolve();
    return jobs.run("embed", async () => {
      try {
        const t = Date.now();
        const r = await embedPending(store, embedder, { budgetMs: 60_000, signal: embedAbort.signal });
        if (r.embedded || r.reused || r.pruned?.orphans || r.pruned?.otherModels) {
          log.info(`embed: ${r.embedded} computed, ${r.reused} reused in ${((Date.now() - t) / 1000).toFixed(0)}s${r.more ? ", more waiting" : ""}` +
            (r.pruned?.orphans || r.pruned?.otherModels ? `, dropped ${r.pruned.orphans} orphaned and ${r.pruned.otherModels} old-model vectors` : ""));
        }
        if (r.more && !stopping) {
          embedRetry = setTimeout(() => void embedJob(), 1000);
          embedRetry.unref?.();
        }
      } catch (e) {
        log.warn("embed failed", e);
      }
    });
  };

  let syncTimer: NodeJS.Timeout | undefined;
  if (cfg.ingest.watch) {
    const sync = () => jobs.run("sync", () => syncOnce().catch((e) => log.warn("sync failed", e)));
    await sync();
    // Tick every minute so an interval saved in the UI applies without a restart;
    // syncOnce returns early until the sync or files interval is due.
    syncTimer = setInterval(() => void sync(), 60_000);
    syncTimer.unref?.();
  }

  // Ways-of-working inference (Layer 2): recompute on a slow timer, then refresh
  // the digest so the "Ways of working" block stays current.
  const patternsSafe = async () => {
    try {
      await computePatterns(store, cfg);
      if (digestEnabled(cfg)) await exportSafe();
    } catch (e) {
      log.warn("pattern recompute failed", e);
    }
  };
  let patternsTimer: NodeJS.Timeout | undefined;
  if (cfg.patterns.enabled) {
    const patterns = () => jobs.run("patterns", patternsSafe);
    await patterns();
    patternsTimer = setInterval(() => void patterns(), cfg.patterns.intervalMs);
    patternsTimer.unref?.();
  }

  // Full-text indexes keep deleted rows until rebuilt, and every re-ingest
  // deletes and re-inserts a session's rows. Rebuild them concurrently once per
  // interval; a stamp file keeps restarts from postponing it forever.
  let optimizeTimer: NodeJS.Timeout | undefined;
  if (cfg.ingest.optimizeIntervalMs > 0) {
    const stamp = path.join(cfg.dataDir, "optimize.stamp");
    const optimize = () => jobs.run("optimize", async () => {
      const last = fs.existsSync(stamp) ? fs.statSync(stamp).mtimeMs : 0;
      if (Date.now() - last < cfg.ingest.optimizeIntervalMs) return;
      try {
        const r = await store.maintenance.rebuildTextIndexes();
        const mb = (n: number) => (n / 1048576).toFixed(0);
        const freed = r.reduce((n, x) => n + x.before - x.after, 0);
        log.info(`optimize: rebuilt ${r.length} text indexes in ${r.reduce((n, x) => n + x.seconds, 0).toFixed(0)}s, freed ${mb(freed)} MB`);
        fs.writeFileSync(stamp, new Date().toISOString());
      } catch (e) {
        log.warn("optimize failed", e);
      }
    });
    optimizeTimer = setInterval(() => void optimize(), 3_600_000);
    optimizeTimer.unref?.();
  }

  // Rules-file injection (no-MCP fallback): render digest now + on an interval
  // (a safety net in case nothing changed but the file was removed/edited).
  // Checked every minute so an interval saved in the UI applies without a restart.
  let mdcTimer: NodeJS.Timeout | undefined;
  if (digestEnabled(cfg)) {
    const exportJob = () => jobs.run("export", async () => { await exportSafe(); });
    await exportJob();
    mdcTimer = setInterval(() => {
      if (Date.now() - lastExportAt >= reloadConfig().mdc.intervalMs) void exportJob();
    }, 60_000);
    mdcTimer.unref?.();
  }

  // Raw session archive. Kept off the maintenance queue: a first snapshot can take
  // minutes and must not hold up sync. Shutdown aborts it between files.
  let archiveTimer: NodeJS.Timeout | undefined;
  let archiving: Promise<void> | null = null;
  const archiveAbort = new AbortController();
  let lastArchivePrune = 0;
  if (cfg.archive.enabled) {
    const archive = () => {
      archiving ??= snapshotNow(cfg, store, { signal: archiveAbort.signal })
        .then(async (r) => {
          if (r.id) log.info(`archive snapshot ${r.id}: ${r.changed} changed, ${r.newChunks} new chunk(s), ${(r.bytesNew / 1048576).toFixed(1)} MB in ${r.seconds.toFixed(1)}s`);
          for (const e of r.errors) log.warn(`archive: ${e.s}/${e.p}: ${e.error}`);
          if (Date.now() - lastArchivePrune > 86_400_000) {
            lastArchivePrune = Date.now();
            const p = await pruneArchive(cfg, store, { apply: true });
            if (p.drop.length) log.info(`archive retention: dropped ${p.drop.length} snapshot(s), freed ${(p.bytesFreed / 1048576).toFixed(1)} MB`);
          }
        })
        .catch((e) => {
          if ((e as Error).name !== "AbortError") log.warn("archive snapshot failed", e);
        })
        .finally(() => { archiving = null; });
      return archiving;
    };
    void archive();
    archiveTimer = setInterval(() => void archive(), cfg.archive.intervalMs);
    archiveTimer.unref?.();
  }

  log.info("memory-daemon running. Ctrl-C to stop.");

  const shutdown = async () => {
    log.info("shutting down...");
    stopping = true;
    embedAbort.abort();
    if (embedRetry) clearTimeout(embedRetry);
    if (syncTimer) clearInterval(syncTimer);
    if (mdcTimer) clearInterval(mdcTimer);
    if (patternsTimer) clearInterval(patternsTimer);
    if (optimizeTimer) clearInterval(optimizeTimer);
    if (archiveTimer) clearInterval(archiveTimer);
    archiveAbort.abort();
    await archiving;
    await jobs.idle();
    await enricher.stop();
    await store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  log.error("daemon fatal", err);
  process.exit(1);
});
