/**
 * Read-only local web server for the visualization UI.
 *
 *   GET /api/stats            counts, per-project, per-day, top files
 *   GET /api/graph[?project=] nodes + edges (sessions/files/projects)
 *   GET /api/timeline         sessions for the timeline swimlanes
 *   GET /api/profile          inferred ways-of-working patterns (Layer 2)
 *   GET /api/profile/evidence?key=  citations behind one pattern
 *   POST /api/profile/pref     pin/mute/unpin (loopback write exception)
 *   GET /api/decisions[?project=&kind=]  extracted decisions/gotchas/TODOs
 *   GET /api/search?q=[&project=]
 *   GET /api/session/:id      drill-down (summary, prompts, files, decisions)
 *   GET /api/related/:id      related sessions/files/notes (shared-file co-occurrence)
 *   GET /api/tool-calls?session=[&offset=&limit=]  a session's tool calls with excerpts
 *   GET /api/tool-call/:id/result  a tool call's full result, scrubbed, from the live files or the archive
 *   GET /api/documents?corpus=note|file[&q=&project=&prefix=&ext=&sort=mtime|name&limit=&offset=]
 *   GET /api/document?path=   one document (title + content)
 *   GET /api/config           notes/files ingest settings and session skip prefixes
 *   POST /api/config          save those settings to .env
 *   POST /api/prune-sessions  save skip prefixes, then drop matching sessions
 *   GET /*                    static SPA from web/dist
 *
 * Binds to loopback only by default. No auth (local-first, single user). Reads only,
 * except POST /api/profile/pref, POST /api/config, and POST /api/prune-sessions.
 *
 * Run: npm run dev:serve   (or `npm run serve` after build), or ./run.sh serve
 */
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKLOG_KINDS, BACKLOG_STATUSES, claimBacklogItem, createBacklogItem, setBacklogStatus, type BacklogKind, type BacklogStatus } from "../core/backlog.ts";
import { loadConfig, ingestSettings, saveIngestSettings, reloadConfig, type IngestSettingsPatch } from "../core/config.ts";
import { canonicalRepo } from "../core/repos.ts";
import { pruneSessions } from "../ops/maintenance.ts";
import { ArchiveReader, openArchive, restore as restoreArchive } from "../archive/index.ts";
import { getStore } from "../store/index.ts";
import { buildEmbedder } from "../enrichment/registry.ts";
import { log } from "../core/log.ts";
import { graphData, timelineData, statsData, sessionDetail, searchData, decisionsData, relatedData, profileData, patternEvidence, documentsList, documentDetail, backlogData, toolCallsData } from "./data.ts";
import { toolCallResult } from "../ingest/reingest.ts";
import { setPatternPref, type PrefState } from "../patterns/prefs.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, "..", "..", "web", "dist");
const PORT = Number(process.env.MEM_SERVE_PORT ?? "7077");
const HOST = process.env.MEM_SERVE_HOST ?? "127.0.0.1";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

async function serveStatic(res: http.ServerResponse, urlPath: string): Promise<void> {
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const target = path.resolve(WEB_DIR, rel);
  // Prevent path traversal outside WEB_DIR.
  if (!target.startsWith(WEB_DIR)) return void notFound(res);
  try {
    const data = await fsp.readFile(target);
    res.writeHead(200, { "content-type": MIME[path.extname(target)] ?? "application/octet-stream" });
    res.end(data);
  } catch {
    // SPA fallback: serve index.html for unknown non-asset routes.
    if (!path.extname(target) && fs.existsSync(path.join(WEB_DIR, "index.html"))) {
      const html = await fsp.readFile(path.join(WEB_DIR, "index.html"));
      res.writeHead(200, { "content-type": MIME[".html"] });
      res.end(html);
    } else notFound(res);
  }
}

function notFound(res: http.ServerResponse): void {
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const store = await getStore(cfg);
  const embed = buildEmbedder(cfg);
  const hasWeb = fs.existsSync(path.join(WEB_DIR, "index.html"));
  if (!hasWeb) log.warn(`web/dist not built yet (${WEB_DIR}); API is up, UI 404s. Run: (cd web && npm install && npm run build)`);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
      const p = url.pathname;
      if (p.startsWith("/api/")) {
        if (p === "/api/stats") return sendJson(res, 200, await statsData(store));
        if (p === "/api/graph") {
          const num = (k: string): number | undefined => {
            const v = url.searchParams.get(k);
            return v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined;
          };
          return sendJson(res, 200, await graphData(store, {
            project: url.searchParams.get("project") ?? undefined,
            minFileDegree: num("minFileDegree"),
            maxFileDegree: num("maxFileDegree"),
          }));
        }
        if (p === "/api/timeline") return sendJson(res, 200, await timelineData(store));
        if (p === "/api/profile") {
          return sendJson(res, 200, await profileData(store, {
            project: url.searchParams.get("project") ?? undefined,
            includeMuted: url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true",
          }));
        }
        if (p === "/api/profile/evidence") {
          const key = url.searchParams.get("key") ?? "";
          if (!key) return sendJson(res, 400, { error: "key required" });
          return sendJson(res, 200, await patternEvidence(store, key));
        }
        if (p === "/api/profile/pref" && req.method === "POST") {
          let body: { key?: string; state?: string; action?: string };
          try {
            body = JSON.parse(await readBody(req)) as { key?: string; state?: string; action?: string };
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          const key = (body.key ?? "").trim();
          const state = body.state as PrefState;
          if (!key || (state !== "pin" && state !== "mute" && state !== "default")) {
            return sendJson(res, 400, { error: "key and state (pin|mute|default) required" });
          }
          await setPatternPref(store, key, state, body.action);
          return sendJson(res, 200, { ok: true, key, state });
        }
        if (p === "/api/decisions") return sendJson(res, 200, await decisionsData(store, { project: url.searchParams.get("project") ?? undefined, kind: url.searchParams.get("kind") ?? undefined }));
        if (p === "/api/backlog" && req.method === "GET") {
          const raw = url.searchParams.get("status");
          let statuses: BacklogStatus[] | undefined;
          if (raw) {
            const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
            if (parts.some((s) => !BACKLOG_STATUSES.includes(s as BacklogStatus))) {
              return sendJson(res, 400, { error: "unknown status" });
            }
            statuses = parts as BacklogStatus[];
          }
          return sendJson(res, 200, await backlogData(store, {
            project: url.searchParams.get("project") ?? undefined,
            statuses,
            missing: url.searchParams.get("missing") === "1",
            active: url.searchParams.get("active") === "1",
            activeDays: cfg.backlog.activeDays,
          }));
        }
        if (p === "/api/backlog" && req.method === "POST") {
          let body: { text?: string; kind?: string; project?: string; agent?: string };
          try {
            body = JSON.parse(await readBody(req));
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          if (!body.kind || !BACKLOG_KINDS.includes(body.kind as BacklogKind)) {
            return sendJson(res, 400, { error: "unknown kind" });
          }
          try {
            const item = await createBacklogItem(store, {
              text: body.text ?? "",
              kind: body.kind as BacklogKind,
              project: body.project,
              agent: body.agent ?? "",
            });
            return sendJson(res, 200, { item });
          } catch (e) {
            return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (p === "/api/backlog/claim" && req.method === "POST") {
          let body: { agent?: string; project?: string; kind?: string; id?: string };
          try {
            body = JSON.parse(await readBody(req));
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          if (body.kind && !BACKLOG_KINDS.includes(body.kind as BacklogKind)) {
            return sendJson(res, 400, { error: "unknown kind" });
          }
          try {
            const item = await claimBacklogItem(store, {
              agent: body.agent ?? "",
              topic: body.project ? canonicalRepo(body.project) : undefined,
              kind: body.kind as BacklogKind | undefined,
              fingerprint: body.id,
            });
            return sendJson(res, 200, { item });
          } catch (e) {
            return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (p === "/api/backlog/status" && req.method === "POST") {
          let body: { id?: string; status?: string; agent?: string };
          try {
            body = JSON.parse(await readBody(req));
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          if (!body.status || !BACKLOG_STATUSES.includes(body.status as BacklogStatus)) {
            return sendJson(res, 400, { error: "unknown status" });
          }
          try {
            const item = await setBacklogStatus(store, body.id ?? "", body.status as BacklogStatus, body.agent ?? "");
            return sendJson(res, 200, { item });
          } catch (e) {
            return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (p === "/api/search") return sendJson(res, 200, await searchData(store, url.searchParams.get("q") ?? "", url.searchParams.get("project") ?? undefined, embed));
        if (p === "/api/documents") {
          const corpus = url.searchParams.get("corpus") === "file" ? "file" : "note";
          const limit = Number(url.searchParams.get("limit") ?? "60");
          const offset = Number(url.searchParams.get("offset") ?? "0");
          const sort = url.searchParams.get("sort") === "name" ? "name" as const : "mtime" as const;
          return sendJson(res, 200, await documentsList(store, {
            corpus,
            q: url.searchParams.get("q") ?? undefined,
            project: url.searchParams.get("project") ?? undefined,
            prefix: url.searchParams.get("prefix") ?? undefined,
            ext: url.searchParams.get("ext") ?? undefined,
            sort,
            limit: Number.isFinite(limit) ? limit : 60,
            offset: Number.isFinite(offset) ? offset : 0,
          }));
        }
        if (p === "/api/document") {
          const filePath = url.searchParams.get("path") ?? "";
          if (!filePath) return sendJson(res, 400, { error: "path required" });
          const detail = await documentDetail(store, filePath);
          return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: "not found" });
        }
        if (p === "/api/config" && req.method === "GET") {
          return sendJson(res, 200, ingestSettings(reloadConfig()));
        }
        if (p === "/api/config" && req.method === "POST") {
          let body: IngestSettingsPatch;
          try {
            body = JSON.parse(await readBody(req)) as IngestSettingsPatch;
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          try {
            const saved = saveIngestSettings(body);
            return sendJson(res, 200, saved);
          } catch (e) {
            return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (p === "/api/prune-sessions" && req.method === "POST") {
          let body: { skipPrefixes?: string[] } = {};
          const raw = await readBody(req);
          if (raw.trim()) {
            try {
              body = JSON.parse(raw) as { skipPrefixes?: string[] };
            } catch {
              return sendJson(res, 400, { error: "invalid json" });
            }
          }
          try {
            const saved = body.skipPrefixes !== undefined
              ? saveIngestSettings({ cursor: { skipPrefixes: body.skipPrefixes } })
              : ingestSettings(reloadConfig());
            const result = await pruneSessions(store, saved.cursor.skipPrefixes);
            return sendJson(res, 200, { ...result, settings: saved });
          } catch (e) {
            return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (p === "/api/embeddings") {
          const on = cfg.embed !== "none";
          return sendJson(res, 200, {
            mode: cfg.embed,
            ...(on ? { model: cfg.embedding.model, dim: cfg.embedding.dim, coverage: await store.embeddings.coverage() } : { coverage: [] }),
          });
        }
        if (p === "/api/archive") {
          const cfg = reloadConfig();
          return sendJson(res, 200, {
            enabled: cfg.archive.enabled,
            dir: cfg.archive.dir,
            intervalMs: cfg.archive.intervalMs,
            summary: await store.archive.summary(),
            snapshots: await store.archive.snapshots(10),
          });
        }
        if (p === "/api/archive/session") {
          const id = url.searchParams.get("id") ?? "";
          if (!id) return sendJson(res, 400, { error: "id required" });
          return sendJson(res, 200, await store.archive.files({ sessionKey: id }));
        }
        if (p === "/api/archive/restore" && req.method === "POST") {
          let body: { session?: string };
          try {
            body = JSON.parse(await readBody(req)) as { session?: string };
          } catch {
            return sendJson(res, 400, { error: "invalid json" });
          }
          if (!body.session) return sendJson(res, 400, { error: "session required" });
          try {
            const r = await restoreArchive(reloadConfig(), { session: body.session });
            return sendJson(res, 200, { dest: r.dest, files: r.files.map((f) => ({ source: f.source, path: f.path, snapshot: f.snapshot })) });
          } catch (e) {
            return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (p === "/api/archive/file") {
          const source = url.searchParams.get("source") ?? "";
          const rel = url.searchParams.get("path") ?? "";
          const atRaw = url.searchParams.get("at");
          const at = atRaw ? new Date(atRaw) : undefined;
          if (!source || !rel || (at && Number.isNaN(at.getTime()))) return sendJson(res, 400, { error: "source and path required; at must be a date" });
          const reader = new ArchiveReader(openArchive(reloadConfig()));
          const hit = await reader.findFile(source, rel, at);
          if (!hit) return sendJson(res, 404, { error: "not in the archive" });
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": hit.entry.size,
            "content-disposition": `attachment; filename="${path.basename(rel).replace(/[^\w.-]/g, "_")}"`,
          });
          for await (const b of reader.readFile(hit.entry)) res.write(b);
          return res.end();
        }
        if (p === "/api/tool-calls") {
          const session = url.searchParams.get("session");
          if (!session) return sendJson(res, 400, { error: "session is required" });
          const offset = Number(url.searchParams.get("offset") ?? "0");
          const limit = Math.min(Number(url.searchParams.get("limit") ?? "100"), 500);
          return sendJson(res, 200, await toolCallsData(store, session, offset, limit));
        }
        if (p.startsWith("/api/tool-call/") && p.endsWith("/result")) {
          const id = decodeURIComponent(p.slice("/api/tool-call/".length, -"/result".length));
          const r = await toolCallResult(cfg, id);
          return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: "tool call not found in the live files or the archive" });
        }
        if (p.startsWith("/api/session/")) {
          const id = decodeURIComponent(p.slice("/api/session/".length));
          const detail = await sessionDetail(store, id);
          return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: "not found" });
        }
        if (p.startsWith("/api/related/")) {
          const id = decodeURIComponent(p.slice("/api/related/".length));
          return sendJson(res, 200, await relatedData(store, id));
        }
        return sendJson(res, 404, { error: "unknown endpoint" });
      }
      await serveStatic(res, p);
    } catch (err) {
      log.error("request failed", err);
      sendJson(res, 500, { error: String(err) });
    }
  });

  server.listen(PORT, HOST, () => {
    log.info(`memorcy UI on http://${HOST}:${PORT}  (api: /api/stats)`);
  });

  const shutdown = () => {
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  log.error("serve fatal", err);
  process.exit(1);
});
