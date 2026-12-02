# memorcy — Architecture

A local-first, cross-tool **context memory bank** for AI coding sessions. It ingests
session data from Cursor (and other tools) plus your home directory, builds a
**labeled property graph** in PostgreSQL, and serves that memory back to any AI tool
via **MCP**, a **CLI**, and an optional REST/UI.

> Goal: any new session — in any tool — can answer *"what has this user been working
> on, where, and what was decided?"* without re-explaining.

---

## 1. Design decisions (locked)

| Dimension | Choice | Rationale |
|-----------|--------|-----------|
| Scope | Cross-tool + standalone "memory bank" with search | Not locked to Cursor |
| Storage engine | **PostgreSQL 18** + pgvector + pg_textsearch (user-owned cluster, socket only) | One engine: graph tables + HNSW vectors + BM25, all under the PostgreSQL License. Replaced SurrealDB (BSL 1.1) in 2026-10; see `plan/refactor-storage-open-license-v1.md` |
| Graph model | **Labeled Property Graph** as tables | Node tables plus one table per edge type; traversals are joins |
| Language | **TypeScript** (Node 24; Bun optional) | First-class MCP SDK and node-postgres; I/O/model-bound workload |
| Enrichment | **Deterministic + LLM** behind an interface | Free/private baseline, optional richer summaries |
| Coordination bus | **Postgres `LISTEN/NOTIFY`** plus a sweep | Replaces a broker (Pulsar/Redis) — zero extra infra |
| Distribution | Two thin processes + shared core lib | `daemon` (ingest/enrich) + `mcp` (stdio, per tool) |

### Why not the polyglot (Rust + Python) stack?
Excellent for a distributed/team platform, but over-engineered for a personal/standalone
product: 3× the maintenance surface. The workload is dominated by disk I/O, embeddings,
and LLM calls — host-language CPU speed is not the bottleneck. Reserve Rust/Python for a
**proven** hot spot (e.g. heavy local ML), added later behind the provider interfaces.

---

## 2. Topology

```
                 +------------------------------+
                 |   PostgreSQL 18 (run.sh)      |
                 |  LPG + vector + BM25 + NOTIFY |
                 +---------------+--------------+
                                 ^  ^
         connects (socket)       |  |   connects (socket)
          +----------------------+  +----------------------+
          |                                                |
+---------+-----------+                        +-----------+----------+
| memory-daemon (TS)  |                        |  memory-mcp (TS)     |
|  - source adapters  |                        |  - stdio MCP server  |
|  - backfill         |                        |  - query tools       |
|  - LISTEN subscriber|                        |  spawned per AI tool |
|  - enrichment       |                        +-----------+----------+
+---------+-----------+                                    |
          | reads                                          | serves
          v                                                v
  Cursor / Claude / Copilot / home dir            Any AI tool + CLI + UI
```

- **PostgreSQL** is the only external dependency and the single coordination point.
  `run.sh` creates and starts the cluster in `$MEM_DATA_DIR/pg`; it listens on a Unix
  socket only (port 5442, peer auth).
- **memory-daemon**: long-running; discovers + backfills sessions, listens for raw
  sessions, runs enrichment. One per machine.
- **memory-mcp**: thin stdio server, spawned by each AI tool; only *reads* the graph.
- Both share `src/core` (types, queries) and `src/store`. Nothing outside `src/store`
  issues SQL: `src/store/types.ts` is the boundary, `src/store/pg` implements it, and
  `src/store/pg/migrations/NNN_*.sql` hold the schema, applied once each.

---

## 3. Data model (Labeled Property Graph)

### Node tables
| Table | Meaning | Key properties |
|-------|---------|----------------|
| `session` | one AI chat/agent run | `tool`, `external_id`, `project`, `started_at`, `ended_at`, `title`, `summary` |
| `project` | a workspace | `name`, `path`, `slug` |
| `repo` | a git repository | `remote`, `root_path`, `default_branch` |
| `file` | a file referenced/edited | `path`, `repo`, `language` |
| `command` | a shell command run | `text`, `cwd`, `exit_code` |
| `prompt` | a user/assistant message | `role`, `text`, `ts` |
| `decision` | an extracted insight/decision | `text`, `kind`, `confidence` |
| `code_entity` | fn/class/module (optional) | `name`, `kind`, `file` |
| `person` | user identity | `email`, `name` |
| `tool_call` | one tool invocation in a session | `session_id`, `project`, `seq`, `ts`, `tool` (normalized kind), `name`, `args`, `args_text`, `result` (scrubbed, capped), `result_bytes`, `is_error`, `ref` (where the original is) |

### Edges (one table per type)

`contains`, `invoked` and `decided` are not tables: prompt and tool-call rows carry
their `session_id`, and a decision row its `source_table`/`source_id`.

| Edge | From → To | Meaning |
|------|-----------|---------|
| `about` | session → project | session concerns project |
| `maps_to` | project → repo | project is this repo |
| `touched` | session → file | file edited/referenced (props: `op`, `ts`, `count`) |
| `ran` | session → command | command executed |
| `contains` | session → prompt | message belongs to session |
| `follows` | session → session | temporal chain (previous session) |
| `relates_to` | decision → file/project/session | what a decision is about |
| `references` | file → code_entity | symbol reference |
| `authored_by` | session → person | who ran it |
| `invoked` | session → tool_call | tool usage (the row's `session_id`) |

### Indexes
- **Vector**: one `embedding` table (owner table and id, model, text hash, `halfvec`).
  Each embedded table has its own partial HNSW index for the configured model
  (`embedding_hnsw_<model>_<dim>_<table>`). One index over every table returned only
  its 40 nearest vectors of any table, and the table filter then dropped them all.
- **Full-text**: pg_textsearch BM25 expression indexes over a lowercase,
  accent-folded form of session summaries, prompts, decisions, commits, commands,
  tool calls (arguments and result), and document titles and content. Document
  title and content hits are merged by reciprocal rank fusion. These indexes keep
  every deleted or updated row until they are rebuilt. Re-ingest therefore leaves
  unchanged tool calls alone, and the daemon runs `REINDEX INDEX CONCURRENTLY` on
  each BM25 index once a day (`maintenance.rebuildTextIndexes`, `memorcy optimize`).
- **Unique**: `session (tool, external_id)`, `file (repo, path)`, `project (slug)`.

Retrieval is **hybrid GraphRAG**: full-text + vector candidates, then graph expansion
(e.g. "sessions that `touched` this file and their `decision`s").

Hybrid search (`core/queries.ts`) fuses two ranked lists by reciprocal rank fusion:
the top 50 BM25 hits across tables, and the top 50 vector hits across tables, sorted by
cosine similarity. Vector hits weigh 0.8, so a keyword hit outranks a vector hit at
the same rank. Each hit carries `via` (`bm25`, `vector`, or `both`), and a note found
through one of its chunks carries that chunk as `snippet`. Tag and tool filters are
BM25 only. Without vectors, or with `MEM_EMBED=none`, search is BM25 alone.
`memorcy eval` measures both against labelled queries in `test/`.

---

## 4. Common event schema

Every adapter normalizes its source into one stream of `RawEvent`s. Adding a tool =
writing one adapter; nothing downstream changes.

```ts
interface RawEvent {
  tool: string;               // 'cursor' | 'claude' | 'copilot' | ...
  project: string;            // project slug/name
  sessionId: string;          // adapter-stable session id
  ts: string;                 // ISO timestamp
  actor: 'user' | 'assistant' | 'system' | 'tool';
  kind: 'prompt' | 'response' | 'edit' | 'command' | 'tool_call' | 'meta';
  text?: string;
  refs?: EventRef[];          // files, commands, repos, tools
  raw?: unknown;              // original payload (for re-processing)
}
```

The normalizer maps `RawEvent`s to node upserts + edge `RELATE`s.

---

## 5. Source adapters

```ts
interface SourceAdapter {
  id: string;
  discover(): AsyncIterable<SessionRef>;        // enumerate sessions
  read(s: SessionRef): AsyncIterable<RawEvent>; // events for one session
  watch?(onEvent: (e: RawEvent) => void): Disposable; // live capture (optional)
}
```

### Cursor adapter (primary)
Sources on disk (confirmed on this machine):
- `~/.cursor/projects/<project>/agent-transcripts/<uuid>/<uuid>.jsonl` — clean role/text
  transcripts (best signal/byte). **Primary source.**
- `~/.cursor/chats/<hash>/<uuid>/{store.db,meta.json,prompt_history.json}` — the agent's
  chat database: the full message tree, including what came before a context summary,
  and every tool call with its result (`cursor/protobuf.ts`, `cursor/chatdb.ts`). An idle
  database is opened `immutable=1`; a busy one is copied with `VACUUM INTO`. Chats that
  have no transcript become sessions from the database alone.
- `~/.config/Cursor/User/**/state.vscdb` — chat titles / workspace mapping (best effort).
- `~/.cursor/projects/<project>/repo.json`, `~/.cursor/unified_repo_list.json` — project→repo mapping (free `about`/`maps_to` edges).

Live capture: a Cursor **`stop` hook** writes/points at the transcript; the daemon's
`watch()` (fs watcher on the transcripts dir) is specified in
[`SPEC-ingest-watch.md`](./SPEC-ingest-watch.md) and is not yet implemented (the daemon
still polls). `stop` is reliable; `sessionStart` context-injection is historically
flaky — see §8.

### Copilot CLI and VS Code Copilot Chat
- `copilot` reads `~/.copilot/session-state/<uuid>/events.jsonl` (older versions: a loose
  `<uuid>.jsonl`) and pairs `tool.execution_start` with `tool.execution_complete` by
  call id. `workspace.yaml` gives the title and working directory.
- `vscode-copilot` reads `~/.config/Code/User/workspaceStorage/<ws>/chatSessions/*.json`
  and the newer `.jsonl` mutation log (replayed in order). VS Code stores no tool
  arguments or results apart from search hits, so its calls carry the command, the files
  and the tool's own message.
- Projects are the Cursor-style slug of the git root (then the working directory), so one
  repo is one project across tools. An old session with no working directory takes the
  repo of the files it touched, also when that repo has moved since.
- `src/ingest/tools.ts` maps each tool's own names to one kind (`shell`, `read`, `edit`,
  …) and derives `ran` commands and `touched` files from the calls.
- `MEM_INGEST_SOURCES` picks the adapters that run; a disabled one is never constructed.

### Other adapters (stubs)
- `claude` — `~/.claude/**` sessions.
- `codex`, `gemini` — future; same interface.
- `homedir` — git logs + docs/journals (e.g. `**/session_journal.md`) → `decision`/`repo` nodes.

---

## 6. Enrichment

```ts
interface EnrichmentProvider {
  id: string;
  embed?(texts: string[]): Promise<number[][]>;
  summarize?(input: SessionForSummary): Promise<SessionSummary>;
}
```

- **Deterministic** (default, free, private): files touched, commands, repos, prompt
  keywords, temporal `follows` links, git correlation. Covers ~70% of "what happened".
- **LLM** (optional): per-session summary + extracted `decision` nodes. Providers:
  - `ollama` (local, private) via HTTP
  - `openai` / `gemini` (API) via HTTP
- **Embeddings**: a job of their own, described below.
- **Tool outcomes** (`MEM_PATTERNS_TOOLS`, off by default): a call failed when the tool
  reported an error or a shell result shows a non-zero exit code. LLM summaries get the
  failed calls, and pattern inference turns commands and tools that fail often into
  "Known trap" lines with their most common error.

Enrichment runs **reactively**: the daemon listens for newly ingested sessions,
computes a summary, and writes it back.

### Embedding job

`embed/worker.ts` embeds sessions (title and summary without the command dump),
decisions, commits, prompts, file-index documents (title and the first 512 tokens),
and note chunks (heading-aware, about 512 tokens with 64 overlap). Commands and tool
calls stay full-text only.

- A row is waiting when it has no vector for the configured model, or its text hash
  changed. A waiting row whose text matches an embedded one reuses that vector.
- The daemon runs the job after each sync in one-minute slices, so ingest never waits
  on it. A slice that ends with work left queues the next one.
- `MEM_EMBED=transformers` (default) runs `Xenova/bge-small-en-v1.5` (q8, 384 dims) on
  the CPU in a child process (`embed/child.ts`). The child uses about 270 MB while it
  works and exits after five idle minutes, which returns its memory to the system.
  `MEM_EMBED=ollama` calls a local Ollama instead, and `none` turns the job off.
- A new model re-embeds everything. Old vectors are dropped once the new set is
  complete, so search keeps working during the switch.
- `memorcy embed` runs the job in the foreground. Settings in the web UI shows the
  embedder and how many rows per table are waiting.

---

## 7. Coordination via `LISTEN/NOTIFY`

No external broker. The DB is the bus:

1. Ingestion upserts a `session` with status `ingesting`, writes its prompts, files,
   and commands, then sets status `raw`. A session left `ingesting` by a crash looks
   unseen to the next sync, which rewrites it.
2. A trigger sends `NOTIFY` when a session becomes `raw`; the daemon `LISTEN`s.
3. On notification, the daemon claims the session (`raw` → `enriching`, atomically, so
   only one process enriches it), enriches it, and sets status `ready`.
4. Notifications are not stored, so every daemon tick also sweeps for sessions still
   `raw` (missed while the daemon was down or the connection dropped).
5. `memory-mcp` only reads `status = 'ready'` sessions.

This mirrors TrustGraph's Pulsar bus with zero extra infrastructure. If durability/retry
becomes critical, swap in NATS/Redis behind the same producer/consumer seam.

---

## 8. Serving to AI tools

### MCP tools (`memory-mcp`)
| Tool | Purpose |
|------|---------|
| `memory_search(query, project?, kind?, tool?, limit?)` | hybrid FT+vector search (compact index); `tool` searches tool calls of one kind |
| `memory_timeline(anchor?, project?, before?, after?)` | context around a session/event |
| `memory_get(id)` | full detail for a node |
| `graph_query(from, edge, depth?)` | multi-hop traversal (e.g. sessions→file→decisions) |
| `session_resume(project)` | briefing: goal, recent files, open threads, next step |
| `remember(text, refs?)` | write an explicit `decision`/memory |

### Reliable cold-start
Because `sessionStart` hook injection is unreliable, ship an **always-apply rule** that
instructs the agent to call `session_resume` at the start of a chat. The rule is the
trigger; MCP is the data.

### Standalone use
- **CLI**: `memory search`, `memory resume`, `memory backfill`, `memory stats`.
- **REST/UI** (optional, phase 5): a local web search over the same graph.

---

## 9. Privacy & safety

- **Local-only** by default; no data leaves the machine unless an API provider is chosen.
- **Secret scrubbing** on ingest (transcripts, commands, tool arguments and results can
  contain tokens) — `scrubSecrets` before persistence. Full tool results read back from
  the archive are scrubbed on the way out too.
- **Project scoping** to prevent cross-project bleed; global search is explicit.
- Postgres data dir under `~/.local/share/memorcy/pg/`, reachable only through a Unix
  socket in that directory, by the owning OS user.
- The session archive (`$MEM_DATA_DIR/archive`, mode 0700, files 0600) holds raw
  copies of the tools' session files, secrets included: it is not scrubbed, so a
  restore gives back exactly what was there.

### Session archive (`src/archive/`)

Raw layer next to the parsed one. Every hour the daemon walks the sources
(`sources.ts`: Cursor projects, chats and editor state; Copilot CLI; VS Code
Copilot Chat; Claude), skips files whose size and mtime match the last snapshot,
and splits the rest with FastCDC (`cdc.ts`, 256 KiB / 1 MiB / 4 MiB). Each chunk
is stored once as `chunks/ab/<sha256>.zst`; a snapshot is a zstd JSON manifest
listing every file and its chunks, written last, so a crash leaves only
unreferenced chunks. An idle SQLite database is read byte for byte (opening it
would leave `-wal`/`-shm` files beside it); one with pending writes is copied
with `VACUUM INTO`. A lock file keeps one writer at a time across the daemon and
the CLI. Postgres tables `archive_snapshot` and `archive_file` catalog the
snapshots and files (with session keys and when a file vanished at its source);
they can be rebuilt from the manifests. `read.ts` opens any archived file at any
point in time, which restore uses.

`src/ingest/reingest.ts` reads sessions back from the archive. It writes a
session's archived files into a temp tree laid out like the tool's own directories,
points a copy of the config at it, and runs the normal adapter. Stored refs stay
relative to the source root, so a session read from the archive looks exactly like
one read live. The same path serves `GET /api/tool-call/<id>/result`: the call's
full result from the live files, or from the archive when the session is gone.

---

## 10. Build phases (each independently verifiable)

1. **Backfill (Cursor transcripts)** → nodes/edges in the store.
   *Verify:* `graph_query` returns sessions-by-file.
2. **Live `stop`-hook capture** → new sessions appear without rescan.
   *Verify:* start a chat, see the session land.
3. **MCP `session_resume` + always-apply rule** → fresh chat summarizes recent work.
   *Verify:* new chat gives a correct briefing.
4. **Hybrid search (embeddings + FT)** → "find where we discussed X".
   *Verify:* semantic query returns the right session.
5. **Optional:** LLM summaries, home-dir/git correlation, deep `chats` (1.1 GB) backfill,
   REST/UI, more adapters (Claude/Copilot).

---

## 11. Repository layout

```
memorcy/
├─ README.md
├─ doc/
│  ├─ ARCHITECTURE.md       # this file
│  └─ assets/               # banner + images
├─ package.json
├─ tsconfig.json
├─ .env.example
└─ src/
   ├─ core/                 # types, config, db, schema, queries, log
   ├─ adapters/             # SourceAdapter + cursor/copilot/vscode-copilot/claude
   ├─ enrichment/           # EnrichmentProvider + deterministic/llm
   ├─ ingest/               # backfill + live + tools (tool-call meaning) + reingest
   ├─ archive/              # raw session archive
   ├─ daemon/               # long-running ingest+enrich process
   ├─ mcp/                  # stdio MCP server
   └─ cli/                  # standalone CLI
```
