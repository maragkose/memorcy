import type { Config } from "../core/config.ts";
import { getStore } from "../store/index.ts";
import { ArchiveReader, openArchive, prune, reindex, restore, snapshotNow, verify } from "../archive/index.ts";
import { archiveSources } from "../archive/sources.ts";

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

const USAGE = [
  "usage: memorcy archive <now | list | status | session <key> | restore | cat | verify | prune | reindex | sources>",
  "  now [--verbose]                  take a snapshot",
  "  list                             snapshots on disk",
  "  status                           catalog summary and disk usage",
  "  session <key>                    archived files of a session (e.g. cursor::<uuid>)",
  "  restore (--session k | --path glob | --all) [--at time] [--to dir | --in-place [--force]]",
  "  cat <source> <path> [--at time]  print an archived file as it was",
  "  verify [--full]                  check chunks exist (--full: re-hash the latest snapshot)",
  "  prune [--apply]                  apply retention; dry run without --apply",
  "  reindex                          rebuild the catalog from the manifests",
  "  sources                          what gets archived",
].join("\n");

export function parseAt(v: string | undefined): Date | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`--at: not a date: ${v}`);
  return d;
}

export async function archiveCommand(cfg: Config, sub: string | undefined, args: string[], flags: Record<string, string>): Promise<void> {
  switch (sub) {
    case "now": {
      const store = await getStore(cfg);
      const r = await snapshotNow(cfg, store, {
        onFile: flags.verbose === "true" ? (s, p, n) => console.log(`  ${s}/${p} ${mb(n)}`) : undefined,
      });
      if (!r.id) console.log(`no changes since the last snapshot (${r.files} files checked in ${r.seconds.toFixed(1)}s)`);
      else
        console.log(
          `snapshot ${r.id}: ${r.files} files (${mb(r.bytesRaw)}), ${r.changed} changed, read ${mb(r.bytesRead)}, `
            + `stored ${r.newChunks} new chunk(s) ${mb(r.bytesNew)} in ${r.seconds.toFixed(1)}s`
            + (r.catalog ? `; catalog +${r.catalog.added} new, ${r.catalog.changed} changed, ${r.catalog.deleted} deleted at source` : ""),
        );
      for (const e of r.errors) console.log(`  error ${e.s}/${e.p}: ${e.error}`);
      return;
    }
    case "list": {
      const dir = openArchive(cfg);
      for (const id of await dir.snapshots()) {
        const m = await dir.readManifest(id);
        console.log(`${id}  ${String(m.files.length).padStart(6)} files  ${mb(m.files.reduce((n, f) => n + f.size, 0)).padStart(10)}${m.errors.length ? `  ${m.errors.length} error(s)` : ""}`);
      }
      return;
    }
    case "status": {
      const store = await getStore(cfg);
      const s = await store.archive.summary();
      const u = await openArchive(cfg).usage();
      console.log(`archive      ${cfg.archive.dir}${cfg.archive.enabled ? "" : " (daemon snapshots off: MEM_ARCHIVE=false)"}`);
      console.log(`snapshots    ${s.snapshots}${s.last ? `, last ${s.last.takenAt}` : ""}`);
      console.log(`files        ${s.files} (${s.deleted} deleted at source)`);
      console.log(`sessions     ${s.sessions} (${s.deletedSessions} deleted at source)`);
      console.log(`on disk      ${mb(u.chunkBytes + u.snapshotBytes)} (${u.chunks} chunks, manifests ${mb(u.snapshotBytes)})`);
      return;
    }
    case "session": {
      const key = args[0];
      if (!key) throw new Error("usage: memorcy archive session <key>");
      const store = await getStore(cfg);
      const files = await store.archive.files({ sessionKey: key });
      if (files.length === 0) console.log("no archived files for that session");
      for (const f of files) console.log(`${f.deletedAt ? "deleted " : "        "}${f.source}/${f.path}  ${mb(f.size)}  v${f.versions}  last ${f.lastSeen}`);
      return;
    }
    case "restore": {
      const r = await restore(cfg, {
        session: flags.session,
        glob: flags.path,
        all: flags.all === "true",
        at: parseAt(flags.at),
        to: flags.to,
        inPlace: flags["in-place"] === "true",
        force: flags.force === "true",
      });
      const written = r.files.filter((f) => f.status === "written");
      const kept = r.files.filter((f) => f.status === "exists");
      for (const f of written) console.log(`restored ${f.target}  (snapshot ${f.snapshot})`);
      for (const f of kept) console.log(`exists   ${f.target}  (left alone; --force to overwrite)`);
      console.log(`${written.length} file(s) restored${r.dest ? ` under ${r.dest}` : " in place"}`);
      return;
    }
    case "cat": {
      const [source, rel] = [args[0], args[1]];
      if (!source || !rel) throw new Error("usage: memorcy archive cat <source> <path> [--at time]");
      const hit = await new ArchiveReader(openArchive(cfg)).findFile(source, rel, parseAt(flags.at));
      if (!hit) throw new Error("not in the archive");
      for await (const b of new ArchiveReader(openArchive(cfg)).readFile(hit.entry)) process.stdout.write(b);
      return;
    }
    case "verify": {
      const r = await verify(cfg, { full: flags.full === "true" });
      console.log(`${r.snapshots} snapshot(s), ${r.files} file entries, ${r.chunks} distinct chunks`);
      for (const h of r.missing) console.log(`missing chunk ${h}`);
      for (const c of r.corrupt) console.log(`corrupt ${c}`);
      for (const f of r.badFiles) console.log(`hash mismatch ${f}`);
      const bad = r.missing.length + r.corrupt.length + r.badFiles.length;
      console.log(bad ? `${bad} problem(s)` : "ok");
      if (bad) process.exitCode = 1;
      return;
    }
    case "prune": {
      const apply = flags.apply === "true";
      const r = await prune(cfg, apply ? await getStore(cfg) : null, { apply });
      console.log(`keep ${r.keep.length} snapshot(s), ${apply ? "dropped" : "would drop"} ${r.drop.length}`);
      for (const id of r.drop) console.log(`  ${id}`);
      console.log(`${apply ? "deleted" : "would delete"} ${r.chunksDeleted} chunk(s), ${mb(r.bytesFreed)}${apply ? "" : "; run with --apply to delete"}`);
      return;
    }
    case "reindex": {
      const n = await reindex(cfg, await getStore(cfg));
      console.log(`catalog rebuilt from ${n} snapshot(s)`);
      return;
    }
    case "sources": {
      const on = cfg.archive.sources;
      for (const s of archiveSources()) console.log(`${on.length && !on.includes(s.id) ? "off " : "on  "}${s.id.padEnd(16)} ${s.root}  ${s.label}`);
      if (cfg.archive.exclude.length) console.log(`excluding paths containing: ${cfg.archive.exclude.join(", ")}`);
      return;
    }
    default:
      console.log(USAGE);
  }
}
