# memorcy

![memorcy](doc/assets/banner.jpg)

A local-first, cross-tool **context memory bank** for AI coding sessions.

It ingests your Cursor, GitHub Copilot CLI, and VS Code Copilot Chat sessions,
including every tool call and its result, builds a **labeled property graph** in
PostgreSQL (nodes: sessions, prompts, tool calls, files, projects; edges: `contains`,
`touched`, `about`), and feeds that memory back into every new AI chat — so a fresh
session already knows what you've been working on.

Two ways the memory reaches your editor:

1. **Rules-file injection (default, zero-config):** the daemon writes an
   always-applied Cursor rule at `~/.cursor/rules/memorcy.mdc`. Every chat,
   in every project, reads it automatically at start. No MCP server, no tool call,
   no admin permission.
2. **MCP + CLI:** query the graph on demand (`search`, `resume`, `stats`).

See [`ARCHITECTURE.md`](./doc/ARCHITECTURE.md) for the full design.

## Table of Contents

- [🏗️ How it works](#️-how-it-works)
- [Stack](#stack)
- [📖 Documentation](#-documentation)
- [🚀 Quick start](#-quick-start)
- [🎯 Usage](#-usage)
- [Visualization (web UI)](#visualization-web-ui)
- [⚙️ Configuration](#️-configuration)
- [Memory use](#memory-use)
- [🛠️ Manual / development](#️-manual--development)
- [Layout](#layout)
- [Status & limitations](#status--limitations)

## 📖 Documentation

| Document | Description |
|----------|-------------|
| **[🏗️ Architecture](./doc/ARCHITECTURE.md)** | Full system design: data model, adapters, enrichment, ingest loops, MCP surface, and phased roadmap |

---

## 🏗️ How it works

```text
Cursor transcripts                PostgreSQL (graph + BM25 + vectors)       Cursor
~/.cursor/projects/**/*.jsonl  ─▶  session ─contains─▶ prompt          ─▶  ~/.cursor/rules/
        │  (adapter)                   └─touched─▶ file                     memorcy.mdc
        │                              └─about───▶ project                  (always-applied)
        ▼                                   ▲                                     ▲
   daemon: poll for new/changed  ──────────┘   digest export (every change) ──────┘
   sessions, enrich, write graph
```

The **daemon** runs these loops:

- **Incremental ingest** — every hour by default (`MEM_INGEST_INTERVAL_MS`) it scans sources for new/changed
  transcripts (by mtime) and ingests only those. Idempotent: re-reading a grown
  transcript converges instead of duplicating.
- **Notes indexing** — on the same tick it walks the configured notes roots and
  indexes new/changed files (see [Notes & files indexing](#notes--files-indexing)).
- **Enrichment** — each session gets a deterministic summary + title (optionally
  an LLM summary / embeddings).
- **Digest export** — whenever something changes (and on a safety-net interval) it
  rewrites the `.mdc` rule file atomically.
- **Index upkeep** — once a day it rebuilds the full-text indexes, which keep
  deleted rows until rebuilt (see [Tool calls](#tool-calls)).

No manual backfill needed once the daemon is running.

## Stack

- **Runtime:** Node ≥ 22 (24 recommended)
- **Store:** PostgreSQL 18 with [pgvector](https://github.com/pgvector/pgvector) (HNSW vectors) and [pg_textsearch](https://github.com/timescale/pg_textsearch) (BM25), in a user-owned cluster on a Unix socket; `LISTEN/NOTIFY` is the job bus
- **Enrichment:** deterministic (default, free, offline) + optional LLM (Ollama / OpenAI / Gemini)
- **Serving:** always-apply `.mdc` rule, CLI, MCP

## 🚀 Quick start

There are two packages for Ubuntu 26.04 on amd64, plus the source install. Each one
ends by running `memorcy setup` for you, which writes the config, registers the MCP
server in `~/.cursor/mcp.json`, and starts a user service. The daemon then ingests
your existing transcripts on its first pass.

### Install from a package

**`.run` (no root, everything bundled).** It brings its own Node and PostgreSQL 18
with both extensions, and installs into `~/.local/opt/memorcy`:

```bash
chmod +x memorcy-<version>-linux-x64.run
./memorcy-<version>-linux-x64.run                  # asks about MCP and the service
./memorcy-<version>-linux-x64.run -- --yes         # accept both
./memorcy-<version>-linux-x64.run -- --help        # --prefix, --no-mcp, --no-service
```

The command is `~/.local/bin/memorcy`. Running a newer `.run` upgrades in place,
keeps the previous version next to it, and restarts the service. To remove it:
`~/.local/opt/memorcy/current/install.sh --uninstall`. Your data and config stay
unless you add `--purge`, which asks first.

**`.deb` (system packages).** It uses the system Node and PostgreSQL. pg_textsearch
is only in the PostgreSQL apt repository (PGDG), so add that first:

```bash
sudo apt install -y postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
sudo apt install ./memorcy_<version>_amd64.deb
memorcy setup                                      # once per user
```

`postgresql-18` also creates a system cluster on port 5432, which memorcy does not
use (see the note under [From source](#from-source)). After a `.deb` upgrade,
restart in each session that runs it:
`systemctl --user restart memorcy`. `sudo apt remove memorcy` leaves every user's
data and config in place.

Both packages keep the config in `~/.config/memorcy/memorcy.env` and the data in
`~/.local/share/memorcy`. Build them from a clean checkout with
`packaging/build.sh deb|run|all`. Output goes to `out/`.

### macOS (Apple Silicon or Intel)

Supported from source. Homebrew has Node and PostgreSQL 18 with pgvector; `pg_textsearch`
has no formula, so build a release tag against the Homebrew PostgreSQL:

```bash
brew install node@24 postgresql@18 pgvector
git clone --branch v1.6.0 --depth 1 https://github.com/timescale/pg_textsearch.git /tmp/pgts && cd /tmp/pgts
make PG_CONFIG=/opt/homebrew/opt/postgresql@18/bin/pg_config
make install PG_CONFIG=/opt/homebrew/opt/postgresql@18/bin/pg_config

cd /path/to/memorcy
./install.sh --yes --no-systemd --no-mcp   # deps, build, .env, ~/.local/bin/memorcy
(cd web && npm install && npm run build)    # the web UI
./run.sh bootstrap                          # cluster, schema, backfill of every tool's sessions
./run.sh cli setup --yes                    # MCP for Claude Code / Grok / Cursor + launchd login agent
```

`run.sh` finds the keg-only Homebrew Node and PostgreSQL itself. The login agent is
`~/Library/LaunchAgents/com.memorcy.agent.plist` (`launchctl bootout gui/$UID/com.memorcy.agent` removes it).

**Sessions read:** Cursor (`~/.cursor`), Claude Code (`~/.claude/projects`), Grok CLI
(`~/.grok/sessions`), Copilot CLI, VS Code Copilot Chat (`~/Library/Application Support/Code/User`).
Each is on when its adapter is in `MEM_INGEST_SOURCES` (default: all) and finds nothing if the tool is absent.

**Digest, per tool** (each turns on by itself when the tool's home directory exists; `MEM_MDC`,
`MEM_MDC_CLAUDE`, `MEM_MDC_GROK` = `true|false|auto`): Cursor gets `~/.cursor/rules/memorcy.mdc`;
Claude Code gets `~/.claude/memorcy.md`, imported from `~/.claude/CLAUDE.md`; Grok gets a managed
block in `~/.grok/AGENTS.md`, cut to fit Grok's 10,000-character limit.

### From source

```bash
# 0. PostgreSQL 18 + extensions (pg_textsearch comes from the PGDG apt repository)
sudo apt install -y postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
sudo apt install postgresql-18 postgresql-18-pgvector postgresql-18-pg-textsearch

# 1. Install (prerequisites, deps, build, .env, data dir; optional MCP)
./install.sh                 # interactive;  ./install.sh --help for flags

# 2. First-time data load (create the cluster + init schema + backfill your transcripts)
./run.sh bootstrap

# 3. Start the services (Postgres + daemon)
./run.sh start
```

memorcy runs its own cluster in `$MEM_DATA_DIR/pg` (socket only, port 5442), so it
does not touch the system cluster that `postgresql-18` creates on 5432. If you do
not need that one: `sudo pg_dropcluster --stop 18 main`.

`./install.sh` ends with `memorcy setup`, which asks whether to register the MCP
server in `~/.cursor/mcp.json` and whether to install a user service so Postgres,
the daemon, and the web UI start at login (`--yes` accepts both, `--no-mcp` and
`--no-systemd` skip them). Run `./run.sh cli setup` again at any time. It leaves
an existing config alone. Boot before login needs `sudo loginctl enable-linger "$USER"`.
Setup prints that command when it cannot enable linger itself.

The config is the checkout's `.env`. Without one, it is
`~/.config/memorcy/memorcy.env`, or the file `$MEM_CONFIG` names.

That's it. Open a new Cursor chat — it now sees your recent history via the
auto-generated rule file. The daemon keeps everything fresh from here on.

## 🎯 Usage

### Automatic (no action needed)

The daemon maintains `~/.cursor/rules/memorcy.mdc`. Inspect what it feeds Cursor:

```bash
cat ~/.cursor/rules/memorcy.mdc
```

### On-demand queries

```bash
./run.sh cli search "postgres schema"                  # hybrid search
./run.sh cli search "release notes" --project home-me-ai --limit 5
./run.sh cli resume --project home-me-ai          # cold-start briefing
./run.sh cli stats                                     # node counts
./run.sh cli export                                    # force-rewrite the .mdc now
./run.sh cli eval                                      # recall and MRR of keyword vs hybrid search
```

**Hybrid search:** `search` fuses BM25 full-text hits with semantic vector hits by
Reciprocal Rank Fusion, so a query also finds text that says the same thing in
other words. The daemon embeds new rows in the background with a small local model
(`Xenova/bge-small-en-v1.5`, downloaded once into `$MEM_DATA_DIR/models`). The first
backfill took about 45 minutes of one laptop CPU core for 600 sessions, 34,000
messages, and 7,700 indexed files. `cli embed` runs it in the foreground. Until vectors exist, and with
`MEM_EMBED=none`, search is pure BM25. A hybrid query takes about 30 ms (50 ms at p95).
The model runs on the CPU only: the repo's `.npmrc` stops `onnxruntime-node` from
downloading its 327 MB of CUDA libraries at install time.

Each hit says what found it in `via`: `bm25` (keywords), `vector` (meaning), or
`both`. `recall` and `ask` print it in the citation, and the web search shows it
beside each result. Settings in the web UI shows the embedder and how many rows per
table still wait for a vector.

Project slugs are the `## headings` in the `.mdc` file.

### Notes & files indexing

Beyond AI sessions, memorcy indexes two document corpora so you do not have to
move files into a vault just to search them:

- **Notes** (`MEM_NOTES_ROOTS`, default `~/Notes`) — deliberate writing. The
  daemon infers structure, decisions, wikilinks, and file mentions (Layer 1).
  Add more vaults with `:` — for example `~/Notes:~/Documents`.
- **Files** (`MEM_FILES_ROOTS`, default `$HOME`) — the same markdown/text/org/rst/PDF
  types, searchable from anywhere under home. No Layer-1 inference. Own 20 min
  cadence (`MEM_FILES_INTERVAL_MS`). Maintenance runs serially, so a large home
  walk can delay session updates instead of increasing peak memory.
  Note vaults are skipped when walking the file roots.

```bash
./run.sh cli notes                 # index the notes vault now
./run.sh cli files                 # index the home-wide file corpus now
./run.sh cli search "quarterly budget"   # both appear as type: "document"
```

- **Safety:** dotdirs, caches, `node_modules`, and obvious secret files (`.env*`,
  `*.pem`, `*.key`, `id_rsa`, `tok.txt`, `credentials`, …) are always skipped, plus
  a per-file size cap (default 1 MB).
- **PDF:** text is extracted if the optional `pdf-parse` dep is installed (it's in
  `optionalDependencies`); otherwise PDFs are indexed by filename only.

### Decisions, gotchas & TODOs

On enrichment, memorcy mines each session transcript for **decisions**
("we decided…", "going with…", "use X instead"), **gotchas** ("gotcha", "root
cause", "the bug was…", "fixed by…"), and **TODOs** ("todo", "next step",
"follow-up"). These are stored as `decision` nodes (`session ->decided-> decision`)
and surfaced three ways:

- **CLI/MCP `search`** — decisions are searchable alongside sessions, prompts, and notes.
- **Web UI** — a dedicated **Decisions** tab (filter by kind, click through to the
  session); also listed in the session drill-down panel.
- **Digest** — up to a few per session appear under each entry in the `.mdc` file,
  marked `→` (decision), `⚠` (gotcha), `☐` (todo).

Extraction is deterministic (no LLM required) and idempotent — re-reading a grown
transcript replaces the session's decisions rather than duplicating them.

### Git integration

memorcy indexes **commits from your local git repos** so your work history and
your code history live in one graph. Each commit becomes a `commit` node (searchable
by message) linked to the files it changed (`commit ->changed-> file`) — reusing the
same `file` nodes sessions touch, which auto-connects commits to the sessions that
worked on those files.

```bash
./run.sh cli git                       # index commits now (daemon also does this)
./run.sh cli search "fix race condition"   # commits appear as type: "commit"
```

- **Repo discovery:** set `MEM_GIT_ROOTS` (a `:`-separated list of repo dirs), or
  leave it empty to auto-discover git repos under `$HOME` (depth `MEM_GIT_SCAN_DEPTH`,
  default 2; caches/dotdirs skipped).
- **Window:** only commits newer than `MEM_GIT_LOOKBACK_DAYS` (default 180) are
  ingested, capped at `MEM_GIT_MAX_COMMITS` per repo (default 500). Sync is
  incremental (hashes already stored are skipped) — disable entirely with `MEM_GIT=false`.

### Ask & recall (local RAG with citations)

Two retrieval commands sit on top of hybrid search:

```bash
./run.sh cli recall "how did we set up hybrid search"   # cited context, no LLM
./run.sh cli ask "why did we pick RRF over reranking?"   # grounded answer + citations
```

- **`recall`** is retrieval-only and always available: it returns the top sources
  (sessions, notes, decisions, commits, prompts) each with a citation line
  `[n] <type> (project, date) — title` and a short snippet.
- **`ask`** feeds those numbered sources to an LLM and asks it to answer using only
  them, citing inline as `[n]`. It needs a model (`MEM_ENRICH=ollama`); with no LLM
  configured it degrades to `recall`. Both honor `--project` and `--limit`, and use
  semantic vectors automatically when embeddings are enabled.

### Related (cross-entity links)

memorcy connects entities by **shared-file co-occurrence**, computed at query time
(always fresh, never stale): for any session it finds other sessions that touched
the same files (ranked by overlap), the files themselves, notes in the same
project, and **commits** that changed those same files.

```bash
./run.sh cli related "auth refactor"   # related sessions/files/notes/commits for the best match
```

In the web UI this appears as a **Related** section in the session drill-down
(click a related session to jump to it).

### Tool calls

Every tool call an agent made is stored with its session: the shell command and
its output, the file it read or edited, the search it ran. Results are scrubbed
of secrets and capped at 8 KB (the middle is cut, head and tail kept). The full
original stays in the tool's own files and in the [session archive](#session-archive).
Calls come from Cursor's chat databases (`~/.cursor/chats`), Copilot CLI's
`events.jsonl`, and VS Code Copilot Chat. VS Code keeps the command and the files
but no results, apart from search hits.

```bash
./run.sh cli search "Could NOT find OpenSSL" --tool shell     # a build error, in any session
./run.sh cli search "permission denied" --tool shell --project home-me-repo
./run.sh cli adapters                                         # which session sources are on
```

`--tool` takes the normalized kind: `shell`, `read`, `edit`, `write`, `search`,
`web`, `todo`, `mcp:<server>/<tool>`. The MCP `memory_search` tool has the same
`tool` filter. In the web UI, a tool-call hit opens its session, and the session
panel lists the session's tool calls with an error badge and an excerpt. **Show
full** reads the complete result back from the live file or the archive.

Turn a tool off with `MEM_INGEST_SOURCES` (for example `cursor,copilot`). Its
sessions stay; `prune-sessions --tool <id>` removes them.

```bash
./run.sh cli reingest --session copilot::<uuid>              # re-read one session (live files, else the archive)
./run.sh cli reingest --session cursor::<uuid> --at 2026-10-01  # as archived on that date
./run.sh cli reingest --deleted                              # sessions deleted at the source, from the archive
./run.sh cli optimize                                        # rebuild the full-text indexes now
```

With `MEM_PATTERNS_TOOLS=true`, commands and tools that fail often become
"Known trap" lines in the digest, with their most common error. For example:
*search calls failed in 102 of 448 runs, most often with `Path does not exist:
/home/me/ai/graphdb`*. That happened after the repo moved. A call failed when the
tool reported an error or the output shows a non-zero exit code. Commands whose
non-zero exit only means "nothing found" (`grep`, `ls`, a pipe into `grep`) are
ignored. LLM summaries also see the failed calls.

The full-text index on tool calls never reclaims a deleted or updated row by
itself. Re-ingest therefore only writes calls that changed, and the daemon
rebuilds the indexes once a day without blocking writes (`MEM_OPTIMIZE_INTERVAL_MS`).
Before that, one day of backfills and re-ingests had grown the database to
1.2 GB. Rebuilt, the same data took 450 MB.

### Session archive

The AI tools delete or rewrite their own session files: Cursor's chat databases,
transcripts, Copilot CLI session folders. The daemon keeps a compressed copy of
them every hour, so a session survives its tool. Files are split into
content-defined chunks, deduplicated, and compressed with zstd, so an hourly
snapshot costs only what changed. On this machine 5.6 GB of session data became
543 MB on the first run; a typical hourly run adds well under 1 MB.

SQLite databases are copied consistently: an idle one byte for byte, one that is
being written through `VACUUM INTO`. Retention keeps every snapshot for 7 days,
then one per day for 90 days, then one per month, and never drops the last copy
of a file.

```bash
./run.sh cli archive status                     # snapshots, files, sessions deleted at source, disk use
./run.sh cli archive session cursor::<uuid>     # archived files of one session
./run.sh cli archive restore --session cursor::<uuid>          # to $MEM_DATA_DIR/restore/<time>/
./run.sh cli archive restore --path 'copilot-cli/session-state/**' --at 2026-10-01 --to /tmp/out
./run.sh cli archive restore --all --in-place   # put back missing files; existing ones are left alone
./run.sh cli archive cat cursor-chats <hash>/<uuid>/meta.json  # print one archived file
./run.sh cli archive verify --full              # check every chunk, re-hash the latest snapshot
./run.sh cli archive prune [--apply]            # retention by hand (the daemon runs it daily)
```

The archive folder is the source of truth; Postgres holds a catalog of it
(`archive reindex` rebuilds that). The session panel in the web UI lists a
session's archived files, marks the ones deleted at source, and restores them.
`reingest` reads sessions back from the archive (see [Tool calls](#tool-calls)).

### Service lifecycle (`run.sh`)

| Command | Purpose |
| --- | --- |
| `./run.sh start [db\|daemon\|all]` | start services (default `all`) |
| `./run.sh stop [db\|daemon\|all]` | stop services |
| `./run.sh restart [db\|daemon\|all]` | stop then start |
| `./run.sh status` | what's running + node counts |
| `./run.sh logs [db\|daemon\|serve]` | tail a service log |
| `./run.sh bootstrap` | start db + init schema + full backfill |
| `./run.sh serve` | start the web UI / API server |
| `./run.sh cli <cmd> …` | run a CLI command (`search`, `notes`, `pin`, `doctor`, …) |

## Visualization (web UI)

A local web app to explore the graph: an interactive **2D/3D force-graph**, a
per-project **timeline**, a **Docs** browser (folder drill-down, recent/name sort,
type chips, notes vault vs home-wide files), a
**decisions** feed, a **stats** dashboard, **Settings** for notes/files roots,
and live **search** with drill-down into a session or a document.

Stack: a tiny Node `http` JSON API (`src/serve`, loopback-only) + a Vite + React +
Tailwind SPA (`web/`) with `react-force-graph` (WebGL).

```bash
# one-time: build the SPA (outputs web/dist, served by the API)
cd web && npm install && npm run build && cd ..

# start it (needs Postgres running)
./run.sh serve            # -> http://127.0.0.1:7077
```

For UI development with hot-reload, run the API and the Vite dev server (it proxies
`/api` to `:7077`):

```bash
./run.sh serve                       # backend API on :7077
cd web && npm run dev                # UI on :5173
```

## ⚙️ Configuration

Copy `.env.example` to `.env` (the installer does this). Key settings:

| Variable | Default | Description |
| --- | --- | --- |
| `MEM_DATA_DIR` | `~/.local/share/memorcy` | Postgres cluster (`pg/`), logs, pid files |
| `MEM_PG_PORT` | `5442` | port of the run.sh cluster (socket only; avoid 5432) |
| `MEM_PG_URL` | the run.sh cluster's socket | connection string, to use another server |
| `MEM_PG_SHARED_BUFFERS` / `MEM_PG_WORK_MEM` | `128MB` / `8MB` | server memory (restart the database to apply) |
| `MEM_PG_MAINTENANCE_WORK_MEM` / `MEM_PG_MAX_CONNECTIONS` | `256MB` / `20` | index builds, connection limit |
| `MEM_ENRICH` | `deterministic` | `deterministic` \| `ollama` \| `openai` \| `gemini` |
| `MEM_EMBED` | `transformers` | `transformers` (local, in a child process of the daemon) \| `ollama` \| `none` |
| `MEM_EMBED_MODEL` / `MEM_EMBED_DIM` | `Xenova/bge-small-en-v1.5` / `384` | embedding model and its dimension; a new model re-embeds everything, then old vectors are dropped |
| `MEM_EMBED_THREADS` | `1` | inference threads for the local model |
| `MEM_MDC` | `true` | write the always-apply rule file |
| `MEM_MDC_PATH` | `~/.cursor/rules/memorcy.mdc` | rule file location |
| `MEM_MDC_LIMIT` | `12` | max sessions in the digest |
| `MEM_MDC_INTERVAL_MS` | `3600000` | digest safety-net re-export cadence (1 h, at least 60 s). The digest is also rewritten after every sync that changes something. Set it in the web UI under Settings, Rules digest |
| `MEM_INGEST_WATCH` | `true` | daemon auto-ingests new/changed sessions |
| `MEM_INGEST_INTERVAL_MS` | `3600000` | how often sessions, notes, and git commits are synced (1 h, at least 60 s). Set it in the web UI under Settings, Session sources, and it applies within a minute |
| `MEM_INGEST_SOURCES` | (all) | session sources to read: `cursor`, `copilot`, `vscode-copilot`, `claude` (stub); `none` reads none |
| `MEM_COPILOT_HOME` / `MEM_VSCODE_USER_DIR` | `~/.copilot` / `~/.config/Code/User` | where Copilot CLI and VS Code keep their sessions |
| `MEM_RICH_RESULT_BYTES` | `8192` | stored text per tool result; the full one stays in the archive. `0` = no cap |
| `MEM_PATTERNS_TOOLS` | `false` | failing commands and tools become "Known trap" digest lines; LLM summaries see failed calls |
| `MEM_OPTIMIZE_INTERVAL_MS` | `86400000` | how often the daemon rebuilds the full-text indexes (24 h). `0` = never |
| `MEM_NOTES` | `true` | index the notes vault (Layer 1) |
| `MEM_NOTES_ROOTS` | `~/Notes` | `:`-separated vaults (add `~/Documents` here if you want) |
| `MEM_NOTES_EXTS` | `.md,.markdown,.txt,.org,.rst,.pdf` | file types to index |
| `MEM_NOTES_MAX_BYTES` | `1000000` | skip files larger than this |
| `MEM_NOTES_IGNORE` | (dotdirs, caches, …) | directory names to skip |
| `MEM_FILES` | `true` | home-wide file index (search only) |
| `MEM_FILES_ROOTS` | `$HOME` | `:`-separated trees; skips note vaults |
| `MEM_FILES_INTERVAL_MS` | `1200000` | file-walk cadence (20 min). Each walk also prunes vanished documents and refreshes My Backlog |
| `MEM_BACKLOG_SKIP` | `/archive/,/reviews/,-findings.md,_output/,/skill.md` | path fragments left out of My Backlog. Empty skips nothing |
| `MEM_BACKLOG_ACTIVE_DAYS` | `7` | a session that touched the file this recently marks the row active |
| `MEM_GIT` | `true` | index commits from local git repos |
| `MEM_GIT_ROOTS` | (auto) | `:`-separated repo dirs; empty = auto-discover under `$HOME` |
| `MEM_GIT_SCAN_DEPTH` | `3` | auto-discovery depth below `$HOME` (0 disables); 3 reaches `~/dev/<group>/<repo>` |
| `MEM_GIT_LOOKBACK_DAYS` | `180` | only ingest commits newer than this |
| `MEM_GIT_MAX_COMMITS` | `500` | cap per repo (newest first) |
| `MEM_SERVE_HOST` / `MEM_SERVE_PORT` | `127.0.0.1` / `7077` | web UI / API bind address |

## Memory use

`run.sh start db` gives Postgres **128 MB of shared buffers**, 8 MB of
`work_mem` per sort or hash, 256 MB for index builds, and at most 20
connections (each memorcy process holds a pool of up to 5). The rest of the
working set is served from the OS page cache. Smaller buffers mean more disk
reads; they do not remove indexed data or disable search.

The `MEM_PG_*` memory settings in `.env` override these defaults. run.sh
writes them to `memorcy.conf` in the cluster on every start, so they take
effect when the database restarts; restarting just the web server or daemon
does not change them.

Daemon ingestion, file scans, pattern inference, and digest exports now share
a serial maintenance queue. Repeated timer ticks coalesce instead of building
up work. A long file scan can delay a session update or digest. Schema
migrations are numbered SQL files applied once each, so opening a connection
does not rewrite data. `run.sh` applies pending ones before it starts the daemon
or the web server, so a slow migration cannot fail their health checks.

**Shared buffers are a cache budget, not a total-process memory limit.** Query
results, per-query `work_mem`, Node processes, and optional ML
models use additional memory. Whole-graph views and pattern inference still
scale with the indexed corpus. The local embedding model runs in a child process
of the daemon that uses about 270 MB while it works and exits after five idle
minutes. Set
`MEM_EMBED=none` and keep `MEM_ENRICH=deterministic` for a setup without ML models.
Narrow `MEM_FILES_ROOTS` if you do not need the whole home directory indexed;
increasing scan intervals reduces work frequency but does not shrink caches.

To apply code changes to an existing installation, build with `npm run build`.
On the next `./run.sh start`, the new database limits apply. If services are
already running, use `./run.sh stop` followed by `./run.sh start` (and
`./run.sh serve` if needed). Stopping only `serve` leaves the database running.
Inspect the database log with `./run.sh logs db`, and use
`ps -o pid,rss,comm -p <pid>` to measure RSS in KiB
after startup and after indexing/search. A strict total-memory ceiling requires
an OS/container limit with headroom; setting it too low can OOM-kill the database.

## 🛠️ Manual / development

`npm test` runs the unit tests and the dependency license check.
`MEM_TEST_PG=true npm test` also runs the store contract against a throwaway
Postgres cluster in a temp directory (it never opens your memorcy database).
Add `MEM_TEST_SURREAL=true`, with `surreal` on `PATH`, to test the SurrealDB
import as well.

### Moving from SurrealDB

Versions before the `pre-postgres` tag stored data in SurrealDB. To import it,
start that SurrealDB (it is only read), then:

```bash
./run.sh start db
./run.sh cli migrate --from surreal --ns <namespace> --db <database>
./run.sh cli migrate --from surreal --ns <namespace> --db <database> --verify
```

`--url`, `--user`, and `--pass` default to `ws://127.0.0.1:8000/rpc`, `root`,
`root`. Every id, pin, tag, and backlog claim is kept. The copy is one
transaction and refuses a non-empty database unless you pass `--force`.
Decisions that no session or document links to are skipped, and `--verify`
reports how many.

```bash
cp .env.example .env
npm install
npm run build            # compile to dist/  (run.sh prefers dist/, falls back to src/)

# run TypeScript directly during development:
npm run dev:cli -- init
npm run dev:cli -- backfill --tool cursor
npm run dev:daemon
```

`backfill` is idempotent, so it's safe to re-run for a full rebuild.

## Layout

```text
src/core/        types, config, queries, graph, backlog, log
src/store/       Store interface; pg/ (Postgres implementation + SQL migrations); migrate (SurrealDB import)
src/adapters/    SourceAdapter + cursor (transcripts, chat databases) / copilot / vscode-copilot / claude (stub) + notes + git
src/enrichment/  EnrichmentProvider + deterministic / llm + run helper
src/export/      MdcExporter (always-apply rules-file digest)
src/ingest/      backfill (full + incremental sync), tools (tool-call meaning), reingest (from the archive) + notes + git + live enrichment subscriber
src/archive/     raw session archive: snapshots, chunk store, reader, restore
src/daemon/      long-running ingest + enrichment + export process
src/mcp/         stdio MCP server
src/cli/         standalone CLI
src/serve/       read-only JSON API + static file server for the web UI
web/             Vite + React + Tailwind SPA (graph / timeline / stats / search)
install.sh       one-time machine setup
run.sh           service lifecycle (start/stop/status/logs/bootstrap/serve)
```

## Status & limitations

- **Cursor**, **Copilot CLI**, and **VS Code Copilot Chat** are implemented; the **Claude** adapter is a stub.
  VS Code keeps no tool results, so its calls are searchable by command and file only.
- Enrichment defaults to deterministic (no network). LLM summaries are opt-in.
  Embeddings are on by default and computed locally on the CPU.
- Ingest is **poll-based** (mtime diff on a short interval), which is robust and
  cheap; a true fs-watcher (`SourceAdapter.watch`) is stubbed for a future phase.
- Single-user, local-first. The database listens only on a Unix socket in your
  data directory and authenticates by OS user (peer auth); there is no TCP port.
