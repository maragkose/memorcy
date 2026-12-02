/**
 * memory-mcp: stdio MCP server, spawned by each AI tool (Cursor/Claude/...).
 * Read-only surface over the graph. Never writes to stdout except MCP JSON-RPC
 * (all logging goes to stderr — see core/log.ts).
 *
 * Register in ~/.cursor/mcp.json:
 *   { "mcpServers": { "memorcy": { "command": "node",
 *     "args": ["/home/me/memorcy/dist/mcp/server.js"] } } }
 */
import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "../core/config.ts";
import { openStore, type Store } from "../store/index.ts";
import { hybridSearch, getNode, graphQuery, resume, topPatterns } from "../core/queries.ts";
import { buildEmbedder } from "../enrichment/registry.ts";
import { log } from "../core/log.ts";

function asText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const embed = buildEmbedder(cfg);

  // Connect lazily, not at startup. On a reboot the DB can still be
  // warming up (cold start) when Cursor spawns us; connecting eagerly here
  // used to throw and exit(1), so Cursor marked memorcy "failed" until a manual
  // reload. Instead we open the stdio transport immediately (so tools are always
  // listed) and connect on first use, retrying while the DB warms up.
  let cached: Store | undefined;
  let inflight: Promise<Store> | undefined;
  async function store(): Promise<Store> {
    if (cached) return cached;
    if (!inflight) {
      inflight = (async () => {
        let lastErr: unknown;
        for (let attempt = 1; attempt <= 5; attempt++) {
          try {
            cached = await openStore(cfg);
            return cached;
          } catch (err) {
            lastErr = err;
            log.warn(`database not ready (attempt ${attempt}/5); retrying in ${attempt}s`);
            await new Promise((r) => setTimeout(r, attempt * 1000));
          }
        }
        throw lastErr;
      })().finally(() => {
        inflight = undefined;
      });
    }
    return inflight;
  }

  // Run a tool body against the DB. Drop the cached handle on error so a later
  // call transparently reconnects (e.g. after the database is restarted).
  async function withDb(fn: (d: Store) => Promise<unknown>) {
    try {
      return asText(await fn(await store()));
    } catch (err) {
      cached?.close().catch(() => {});
      cached = undefined;
      log.error("tool call failed", err);
      return {
        content: [{ type: "text" as const, text: `memorcy error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }

  const { version } = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  const server = new McpServer({ name: "memorcy", version });

  server.tool(
    "memory_search",
    "Hybrid full-text/semantic search over past sessions, prompts, decisions, commits, documents, and tool calls (commands run, files read or edited, with their output). Set `tool` (shell, read, edit, write, search, ...) to search only tool calls of that kind. Each hit's `via` says what found it: `bm25` (keywords), `vector` (meaning), or `both`. Note hits found by meaning carry the matching passage as `snippet`.",
    { query: z.string(), project: z.string().optional(), tag: z.string().optional(), tool: z.string().optional(), limit: z.number().optional() },
    async (args) => withDb((d) => hybridSearch(d, args.query, args, embed)),
  );

  server.tool(
    "memory_get",
    "Fetch the full record for a node id (e.g. session:...).",
    { id: z.string() },
    async (args) => withDb((d) => getNode(d, args.id)),
  );

  server.tool(
    "graph_query",
    "Traverse the graph from a node along an edge path, e.g. '<-touched<-session'.",
    { from: z.string(), edge: z.string() },
    async (args) => withDb((d) => graphQuery(d, args.from, args.edge)),
  );

  server.tool(
    "session_resume",
    "Cold-start briefing for a project: inferred ways of working, recent sessions, files, and open threads.",
    { project: z.string(), limit: z.number().optional() },
    async (args) => withDb((d) => resume(d, args.project, args.limit)),
  );

  server.tool(
    "profile",
    "Inferred ways of working: tech preferences, workflow, recurring decisions, and conventions, each with a support count.",
    { kind: z.string().optional(), limit: z.number().optional(), project: z.string().optional() },
    async (args) =>
      withDb((d) =>
        topPatterns(d, { limit: args.limit ?? 20, kind: args.kind, project: args.project, fillGlobal: Boolean(args.project) }),
      ),
  );

  await server.connect(new StdioServerTransport());
  log.info("memory-mcp connected over stdio (db connects lazily on first use)");
}

main().catch((err) => {
  log.error("mcp fatal", err);
  process.exit(1);
});
