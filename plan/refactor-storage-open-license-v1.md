---
goal: Replace SurrealDB with a permissively licensed store, and decide whether that store can also hold photos and other media
date_created: 2026-10-24
status: 'Completed'
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-brightgreen)

memorcy keeps its graph, full-text indexes, and vectors in SurrealDB 3.2. This plan compares open-license backends against what memorcy actually uses, recommends one, and lays out a migration that keeps every id, pin, tag, and backlog claim.

**Recommendation: PostgreSQL 18 with pgvector, plus pg_textsearch for BM25 ranking.** All three are under the PostgreSQL License, which is MIT-equivalent. It is the stack graphdb already runs. It covers every SurrealDB feature memorcy uses, including the LIVE job bus (as `LISTEN/NOTIFY`). It runs as a user-owned cluster under `MEM_DATA_DIR`, started by `run.sh` and the systemd user unit exactly like SurrealDB is today.

**Photos and other documents are not a database problem.** No database "reads" a photo. The work is extraction: EXIF, OCR text, a caption, and an image embedding. Postgres stores the results well: metadata, text, vectors, a small thumbnail, and the path of the original. Section 4 covers this. Media ingestion is proposed as a follow-up plan, not part of the migration.

Sections 1 to 5 are the investigation. Section 6 onward is the implementation plan.

## 1. Why move

SurrealDB's core is under the Business Source License 1.1. The current `LICENSE` names SurrealDB 3.0, Change Date 2030-01-01, Change License Apache-2.0. The Additional Use Grant forbids offering it as a "Database Service" to third parties. BSL is not an OSI open-source license.

Be clear about what this does and does not mean. memorcy's use (local, single user, not a hosted database for others) is allowed by that grant today. The reason to move is policy and longevity, not a legal block:

- memorcy should be redistributable and embeddable without a license carve-out to explain.
- graphdb's `deny.toml` allows only MIT, Apache-2.0, BSD-2/3, ISC (plus a few named exceptions). memorcy should meet the same bar.
- The SurrealDB file format ties us to one vendor's engine. A 2.x binary cannot open the current 3.x store (see `RESTORE.md` in the backup).

## 2. What memorcy uses from SurrealDB

Measured on the live database on 2026-10-24 and in `src/` at commit `6140695`.

| Feature | Where | Notes |
|---|---|---|
| 14 node tables, mostly `SCHEMALESS` | `src/core/schema.ts` | `object` and `array<string>` fields (`frontmatter`, `tags`, `headings`) |
| 9 relation tables (`about`, `contains`, `touched`, `decided`, `changed`, `mentions`, `links`, `evidence`, `ran`) | `src/core/graph.ts` | `evidence` is polymorphic: a pattern points at sessions, commits, decisions |
| Arrow traversal (`->touched->file.path`, `<-contains<-session.project`) | about 20 queries in `queries.ts`, `data.ts`, `live.ts`, `patterns/engine.ts` | All one or two hops |
| Free-form path traversal | MCP tool `graph_query` → `graphQuery()` in `src/core/queries.ts` | Takes a SurrealQL path string such as `<-touched<-session` and interpolates it into the query unchecked |
| BM25 full-text on 7 fields, custom analyzer `cm_text` (blank, class, camel tokenizers; lowercase, ascii) | `search()` in `src/core/queries.ts` | No stemming. Per-table results are merged by summed raw BM25 score |
| HNSW cosine vectors, 768 dims, 4 fields | `vectorDDL()` | Only created when `MEM_EMBED` is not `none`. It is `none` on this machine |
| `LIVE SELECT` on `session` | `src/ingest/live.ts` | The enrichment job bus. Events are lost while the daemon is down |
| String record ids (`session:`cursor::<uuid>``, `document:`<path>``, `backlog_item:`<fingerprint>``) | everywhere | The web UI, MCP, and backlog fingerprints depend on these strings |
| Export / import | `backup`, `restore` in `src/ops/maintenance.ts` | SurrealQL text dump |

There are **110 `db.query` call sites across 13 files**. Most are in `graph.ts` (29), `maintenance.ts` (16), `data.ts` (16), `queries.ts` (16), and `backlog.ts` (14).

Data volume today: 463 sessions, 29.8k prompts, 7.7k documents (5,016 `.md`, 2,492 `.txt`, 142 `.pdf`, 41 `.rst`), 1.7k decisions, 3.3k commits, 24.6k files. Edges: 29.9k `contains`, 11.7k `touched`, 43.2k `changed`. 213 MB on disk. That is small for any engine below; the choice is about features, operations, and license, not scale.

Four processes use the store at once: the daemon (writes), the web server (reads, backlog writes), the CLI, and the MCP server spawned by Cursor.

## 3. Candidates

Bar: OSI-approved and permissive (PostgreSQL, MIT, BSD, Apache-2.0, ISC). Licenses below were checked on the projects' own pages on 2026-10-24.

| Option | License | Graph | BM25 | Vectors | Multi-process | Verdict |
|---|---|---|---|---|---|---|
| **PostgreSQL 18 + pgvector + pg_textsearch** | PostgreSQL (all three) | Edge tables, recursive CTEs | pg_textsearch 1.5.1 (GA April 2026), fallback built-in `tsvector` | pgvector 0.8.1 HNSW, up to 2,000 dims (`halfvec` 4,000) | Native | **Recommended** |
| SQLite + FTS5 + sqlite-vec | Public domain / MIT or Apache-2.0 | Edge tables, recursive CTEs | FTS5 `bm25()`, mature | sqlite-vec 0.1.9 is brute-force only; ANN indexes are in 0.1.10 alpha | WAL: many readers, one writer | Strong runner-up (ALT-001) |
| PGlite (Postgres in WASM) + pgvector | Apache-2.0 / PostgreSQL | as Postgres | `tsvector` only | pgvector | Single session; `pglite-socket` multiplexing has open interleave/deadlock bug #1046 | Rejected: four processes |
| LadybugDB (Kuzu fork) | MIT | Cypher, native | yes | yes | One read-write process | Rejected: process model; Kuzu itself was archived Oct 2025 |
| LanceDB OSS | Apache-2.0 | none | yes | yes, plus blob columns for images and video | Limited concurrent local writers | Not a primary store. Possible media side index later (ALT-004) |
| Apache AGE on Postgres | Apache-2.0 | Cypher | — | — | Native | Not needed now; recursive CTEs cover one- and two-hop reads (ALT-005) |

Rejected on license alone: ParadeDB `pg_search` (AGPL-3.0), VectorChord (AGPL-3.0 or Elastic License 2.0), ArangoDB (BSL 1.1 since 3.12), Memgraph (BSL), Neo4j Community (GPL-3.0; open source but copyleft, fails the permissive bar), Elasticsearch (AGPL / SSPL / ELv2).

Why Postgres over SQLite, given memorcy is single-user and local:

- `LISTEN/NOTIFY` replaces the LIVE job bus directly. SQLite has no cross-process notification, so the bus would become polling.
- pgvector's HNSW is mature. sqlite-vec's approximate indexes are still alpha. Brute force is fine for today's text vectors but not for a growing photo library with its own image vectors.
- Writers do not queue behind each other. The daemon's hourly file walk writes for minutes. Under SQLite every backlog claim from the web UI waits on it.
- Same engine, migration habits, and text-prep function (`fts_prep`) as graphdb.
- If memorcy ever becomes a shared team service, nothing changes.

What SQLite would win: no server, one file, no `sudo` at install time, backup by file copy. Pick ALT-001 instead if those matter more than the four points above.

## 4. Photos and other documents

The question is whether memorcy could consume photos, scans, office files, and audio if it sat on Postgres. Yes, and the backend barely matters. memorcy indexes files in place today (a `document` row holds the path and the extracted text, not the file). Media follows the same model:

| Input | Extracted into the database | Permissive tool |
|---|---|---|
| Photo (`.jpg`, `.png`, `.heic`, …) | EXIF (date, camera, GPS), OCR text, optional caption, image embedding, ≤64 KB thumbnail | tesseract.js (Apache-2.0) for OCR; transformers.js (Apache-2.0, already an optional dependency) running CLIP for 512-dim image vectors; captions through the existing Ollama path |
| Scanned PDF | OCR text per page | tesseract.js after rasterizing pages |
| Text PDF | text layer | `pdf-parse`, already used |
| Office (`.docx`, `.pptx`, `.xlsx`, `.odt`) | text, headings, tables | pick a reader in the media spike after a license check, or run Apache Tika (Apache-2.0, needs a JVM) as a catch-all |
| Audio / video | transcript text | Whisper models through transformers.js |

In Postgres that becomes: new columns on `document` (`kind`, `mime`, `sha256`, `width`, `height`, `taken_at`, `exif jsonb`, `thumb bytea`) and one `embedding` table keyed by owner and model. pgvector can index several models in one column with a partial expression index per model, for example `USING hnsw ((vec::vector(512)) vector_cosine_ops) WHERE model = 'clip-vit-b16'`. A text query is embedded once per model (CLIP's text encoder for images, the text model for prose), and the per-model results join the existing Reciprocal Rank Fusion. Originals never enter the database.

SQLite or LanceDB could store the same rows. LanceDB is the stronger choice only if the library grows to millions of images with blob-heavy workloads. That is why ALT-004 keeps it as an optional side index, not the primary store.

## 5. Target design (summary)

- **Server.** PostgreSQL 18 and pgvector from Ubuntu's own repositories (`postgresql-18`, `postgresql-18-pgvector`). `pg_textsearch` from the PGDG repository (`postgresql-18-pg-textsearch`), required. `run.sh start db` runs a user-owned cluster at `$MEM_DATA_DIR/pg` with `pg_ctl`. It listens on a Unix socket in `$MEM_DATA_DIR/pg/run`, with no TCP by default, so there is no password to store. If TCP is enabled, it uses port 5442, never 5432 (graphdb's Docker Postgres).
- **Schema.** Typed tables with text primary keys that equal today's SurrealDB ids. One-to-many relations become foreign keys (`prompt.session_id`, `decision.source_table`/`source_id`). Many-to-many relations become join tables (`touched`, `changed`, `mentions`, `links`, `ran`, `evidence`). A view, `edge_all(kind, src_table, src_id, dst_table, dst_id)`, backs the MCP path tool. `jsonb` holds `frontmatter` and `profile`; `text[]` holds `tags` and `headings`.
- **Text search.** BM25 expression indexes over `fts_prep(column)` (camel/class splitting, punctuation to spaces) under the `memorcy_text` configuration (`simple` plus `unaccent`, no stemming), matching `cm_text`. There are no stored `tsv` columns. pg_textsearch provides the BM25 indexes and ranking. Startup fails with a clear message if the extension is missing.
- **Job bus.** A trigger on `session` calls `pg_notify('memorcy_session_raw', id)` when `status = 'raw'`. The daemon listens on a dedicated connection and claims rows with `UPDATE … SET status = 'enriching' WHERE id = $1 AND status = 'raw' RETURNING`. A sweep at startup and on each ingest tick picks up rows that were written while the daemon was down. LIVE never did this.
- **Code boundary.** All SQL moves into `src/store/`, one module per domain. Nothing outside `src/store/` builds a query.

## 6. Requirements & Constraints

- **REQ-001**: Every storage-layer runtime dependency is under PostgreSQL, MIT, BSD-2/3, Apache-2.0, ISC, or 0BSD. AGPL, SSPL, BSL, and ELv2 are rejected. A license check in `npm test` enforces this for npm dependencies.
- **REQ-002**: `search`, `recall`, `ask`, `related`, `resume`, the web API, and the MCP tools return the same result types and fields as today.
- **REQ-003**: Every id visible outside the store is unchanged: session ids, document paths, decision ids, commit hashes, backlog fingerprints, pattern keys. Web links, pins, tags, and backlog claims survive migration.
- **REQ-004**: The daemon, the web server, the CLI, and the MCP server work at the same time without lock errors.
- **REQ-005**: A session written with `status = 'raw'` while the daemon is stopped is enriched after the daemon starts.
- **REQ-006**: Migration is lossless: equal row counts per table, equal edge counts per relation, identical `pinned`, `tags`, backlog `status`/`claimed_by`/`claimed_at`, and every `pattern_pref` row. Two relations are compared differently. `about` has a primary key on (source, project), and SurrealDB holds 6,424 `about` rows for 1,832 distinct pairs, so the check compares distinct pairs. `touched` and `ran` keep one row per occurrence (the pattern engine counts repeats), so their raw counts must match. Decisions with no `decided` edge (714 on 2026-10-24, leftovers of an older extractor: markdown headings, table rows, checklist lines) belong to nothing and are not copied; `--verify` reports their count, and the search gate leaves them out of the reference lists.
- **REQ-007**: No Docker. Data lives under `MEM_DATA_DIR`. `run.sh start|stop|status` and `~/.config/systemd/user/memorcy.service` keep working with no change for the user.
- **REQ-008**: The MCP `graph_query` tool accepts today's path syntax (`<-touched<-session`, `->decided->decision`, up to depth 3).
- **REQ-009**: `backup` writes a `pg_dump` custom-format file. `restore` reads one. A cold copy of `$MEM_DATA_DIR/pg` with the server stopped also restores.
- **REQ-010**: Postgres memory defaults stay near today's budget: `shared_buffers = 128MB`, `work_mem = 8MB`, `maintenance_work_mem = 256MB`, `max_connections = 20`. Each is overridable in `.env`.
- **CON-001**: PostgreSQL and pgvector come from Ubuntu 26.04's own repositories. `pg_textsearch` requires adding the PGDG apt repository, which supports 26.04 (`resolute`). The installer prints both setup steps.
- **CON-002**: Installing `postgresql-18` on Ubuntu creates and starts a system cluster on port 5432, which clashes with graphdb's container. The installer prints the steps to stop it: set `create_main_cluster = false` in `/etc/postgresql-common/createcluster.conf` before installing, or `sudo pg_dropcluster --stop 18 main` after.
- **CON-003**: Migration reads SurrealDB and never writes to it. `~/.local/share/context-memory/db` stays untouched for rollback until the user deletes it.
- **CON-004**: Across tables, results merge by Reciprocal Rank Fusion, not by summing raw BM25 scores. Scores from different indexes are not comparable in either engine.
- **CON-005**: `src/mcp/server.ts` stays read-only, as in the backlog plan.
- **SEC-001**: No caller-supplied string is spliced into SQL. The `graph_query` path is parsed against a whitelist of edge and table names (TASK-013). Today's SurrealDB version interpolates it raw, so Phase 1 adds the same parser on SurrealDB.

## 7. Implementation Steps

### Phase 0 — Baseline and spike

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | Add `memorcy baseline --out <file>`. On SurrealDB, write per-table row counts, per-relation edge counts, and the top 10 results for 30 golden queries. Take the queries from real `search` and `recall` usage in prompts tagged to `memorcy`, `acme-db`, `graphdb`, and `kvstore`. Commit the query list as `test/golden-queries.txt`; keep the output file out of git. | ✅ | 2026-10-24 |
| TASK-002 | Spike in `spikes/pg-search/` (not shipped, removed 2026-10-25, see git history): load documents, prompts, and decisions into a scratch Postgres 18 cluster with pg_textsearch. Compare its BM25 results against the baseline. Record top-10 overlap per query, p95 latency, and index size. Port `fts_prep` from graphdb and test camelCase, `snake_case`, file paths, and version strings. | ✅ | 2026-10-24 |
| TASK-003 | Write the spike result into the Decisions section: the TEST-004 thresholds and any `fts_prep` changes. | ✅ | 2026-10-24 |

### Phase 1 — Store boundary on SurrealDB (no behavior change)

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-004 | Create `src/store/` with `index.ts` exporting a `Store` interface and one module per domain: `sessions.ts`, `documents.ts`, `decisions.ts`, `commits.ts`, `search.ts`, `graph.ts`, `backlog.ts`, `patterns.ts`, `maintenance.ts`, `jobs.ts`. Functions take and return plain typed objects, never record-id strings with a table prefix. Done with `views.ts` for read models; decisions live in `sessions.addDecision` and `views.decisions` instead of a separate module. | ✅ | 2026-10-24 |
| TASK-005 | Implement `src/store/surreal/` by moving today's SurrealQL out of `core/graph.ts`, `core/queries.ts`, `core/backlog.ts`, `serve/data.ts`, `ingest/live.ts`, `ingest/backfill.ts`, `patterns/engine.ts`, `patterns/prefs.ts`, `ops/maintenance.ts`, `rag/index.ts`, `cli/index.ts`. Callers use the `Store` interface. Validate the `graph_query` path against a whitelist (SEC-001). Checked by running the old and new `search()` side by side on the live database: all 180 lists (30 queries, merged and per table) identical. | ✅ | 2026-10-24 |
| TASK-006 | Change cross-table merging in `search()` to Reciprocal Rank Fusion (CON-004). Re-run the baseline and record the new numbers as the reference for Phase 4. Reference: `baseline-surreal-2026-10-24T15-58-55-577Z.json`. Each hit belongs to one table, so fusion interleaves tables by rank, with ties in `SEARCH_TABLES` order. Effect on the 30 golden queries: the first result is a session for 27 queries (before: prompts for 17, sessions for none). The top-10 slots split about evenly across the five tables (before: prompts 140 of 300, sessions 17). Cost: a weak first hit from one table now outranks a strong second hit from another. | ✅ | 2026-10-24 |
| TASK-007 | `rg "db\.query|\.query<" src --glob '!src/store/**'` returns nothing. `npm test` and `MEM_TEST_SURREAL=true npm test` pass. `src/core/db.ts` removed. | ✅ | 2026-10-24 |

### Phase 2 — Postgres schema and store

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-008 | Add numbered SQL migrations in `src/store/pg/migrations/` (`001_extensions.sql` … ). `001` creates `vector`, `unaccent`, and `pg_textsearch`. A `schema_migrations` table makes them run once. Migrations run under an advisory lock, one transaction per file. `npm run build` copies the `.sql` files into `dist/`. | ✅ | 2026-10-24 |
| TASK-009 | Tables per section 5, with today's ids as `text` primary keys. Upserts use `INSERT … ON CONFLICT (id) DO UPDATE`, and the update list excludes `status`, `claimed_by`, `claimed_at`, `created_at`, `pinned`, and `tags`, preserving REQ-005 of the backlog plan. `touched` and `ran` keep one row per occurrence; `about` dedupes (REQ-006). Postgres `text` cannot hold NUL, which SurrealDB accepted and real files contain, so the pool's client strips NUL from string parameters and `jsonb` values. | ✅ | 2026-10-24 |
| TASK-010 | `fts_prep(text)` as an immutable SQL function. pg_textsearch BM25 expression indexes on `fts_prep()` of `session.summary`, `prompt.text`, `document.title`, `document.content`, `decision.text`, `commit.message`, `command.text`; no stored `tsv` columns. | ✅ | 2026-10-24 |
| TASK-011 | `embedding(owner_table, owner_id, model, dim, vec vector)`. One partial HNSW index per configured model at its dimension (section 4). Replaces the four `*_embedding` fields. | ✅ | 2026-10-24 |
| TASK-012 | Implement `src/store/pg/` with the `pg` driver (MIT) and one pool per process (`max` 5). `jobs.ts` uses a dedicated client for `LISTEN memorcy_session_raw`; it reconnects with backoff and re-reports `raw` sessions after a reconnect. The daemon's startup and per-tick sweep, and the `UPDATE … RETURNING` claim, are wired in Phase 3 together with the daemon switch. Checked by a full ingest of the live corpus into a scratch database (480 sessions, 47,645 events, 7,710 documents, 835 commits from the 27 repositories on disk, 116 patterns), the CLI read commands, and every web API endpoint. | ✅ | 2026-10-24 |
| TASK-013 | `graph.ts`: parse the MCP path grammar `((<-|->)edge(<-|->)table)+` into joins over `edge_all`. Reject unknown edge or table names. Cap depth at 3. | ✅ | 2026-10-24 |
| TASK-014 | `MEM_PG_URL` (default `postgresql:///memorcy?host=$MEM_DATA_DIR/pg/run&port=5442`). A development-only `MEM_STORE=surreal|postgres` switch lets both stores run the same tests; it is removed at cutover. | ✅ | 2026-10-24 |

### Phase 3 — Runtime and installer

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-015 | Daemon on Postgres: subscribe through `store.jobs.onRawSession`, sweep `rawKeys()` at startup and on each ingest tick, and claim each session with `sessions.claimRaw` (`UPDATE … SET status = 'enriching' WHERE id = $1 AND status = 'raw'`) so two wake-ups never enrich the same session (REQ-005). `sessions.upsert` marks a session `ingesting` until the writer sets `raw` or the summary, because the insert used to fire the notification before any prompt was written; `mtimes()` reports `ingesting` sessions as unseen so an interrupted write is redone. `run.sh start db` (with `MEM_STORE=postgres`): `initdb` into `$MEM_DATA_DIR/pg/data` on first start (peer auth, no TCP), write `memorcy.conf` from REQ-010 plus `shared_preload_libraries`, `listen_addresses = ''`, `unix_socket_directories`, and port 5442 (`MEM_PG_PORT`), include it from `postgresql.conf`, `pg_ctl start`, and create the `memorcy` database. `stop`, `status`, and `logs db` follow. | ✅ | 2026-10-24 |
| TASK-016 | `install.sh`: check for `pg_ctl` and the `vector` and `pg_textsearch` extensions. If any is missing, print the PGDG repository setup and the exact `sudo apt install postgresql-18 postgresql-18-pgvector postgresql-18-pg-textsearch` command; stop when `MEM_STORE=postgres`. Warn when a system cluster is online on 5432 (CON-002). | ✅ | 2026-10-24 |
| TASK-017 | `backup` and `restore` call `pg_dump -Fc` and `pg_restore --clean` against the socket. Covered by the store contract. | ✅ | 2026-10-24 |
| TASK-018 | `README.md`: replace the SurrealDB sections (Stack, Memory use, Configuration rows). `doc/ARCHITECTURE.md`: update the store and job-bus sections. Moved to land with TASK-022: until the cutover the docs would describe a store that is not running. The README also gained the PGDG install steps and a "Moving from SurrealDB" section. | ✅ | 2026-10-24 |

### Phase 4 — Data migration and cutover

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-019 | `memorcy migrate`. Reads SurrealDB with `MEM_DB_*` and writes Postgres tables directly (`src/store/migrate.ts`) with the original ids, in one transaction for the whole copy. Node tables page by record id, which stays correct while the daemon writes (offset paging repeated rows in the rehearsal); edge-derived sets are read in one snapshot query. Prompts are ordered by session, `ts`, then id, since SurrealDB keeps no insertion order. It refuses to run if the target has rows, unless `--force` is passed. Rehearsal on the live corpus into a scratch database: 104 s. | ✅ | 2026-10-24 |
| TASK-020 | `memorcy migrate --verify [--misses]`: REQ-006 counts and field checks, then the golden queries against live SurrealDB (the Phase 1 code) under the D6 gates. Non-zero exit on any failure. Rehearsal: pins, tags, backlog claims, and pattern prefs identical; search overlap 0.73 and first result in the reference top 3 for 73% of 133 pairs (gates 0.70 and 70%). Row counts differed only where the running daemon re-ingested sessions between copy and check, which the cutover avoids by stopping it. | ✅ | 2026-10-24 |
| TASK-021 | Tag the last SurrealDB commit `pre-postgres`, then do a hard cutover: stop memorcy, run the migration and verification, start on Postgres with `systemctl --user restart memorcy`. Rollback means checking out `pre-postgres`, rebuilding, and restarting; the RocksDB directory is untouched (CON-003). Done with the daemon stopped: copy 49 s; every row and relation count exact; curated fields identical; 714 unlinked decisions skipped (approved); search overlap 0.75 and top-3 76% of 133 pairs. | ✅ | 2026-10-24 |

### Phase 5 — Remove SurrealDB (same release as cutover)

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-022 | Delete `src/store/surreal/`, `src/core/schema.ts`, the `MEM_STORE` switch, `MEM_DB_*` settings, and the SurrealDB steps in `install.sh` and `run.sh`. Keep the `surrealdb` npm package only as a dependency of `migrate --from surreal` (read-only source), and drop it one release later. The source now comes from `--url`, `--ns`, `--db`, `--user`, and `--pass`. `migrate --verify` keeps the counts and field checks; the search comparison went with the SurrealDB store it queried, having done its job at cutover. The migration test seeds SurrealDB from `test/fixtures/surreal-seed.surql`, exported from the SurrealDB store before its removal. The RocksDB memory tests were dropped; the backlog claim test now runs on Postgres. `run.sh` also lets exported variables win over `.env`, as the Node processes already did. | ✅ | 2026-10-24 |
| TASK-023 | Add the REQ-001 license check to `npm test`: walk `node_modules` production dependencies and fail on any license outside the allowlist. Implemented as `test/licenses.test.mjs` over `package-lock.json` (no install needed), with SPDX `AND`/`OR` handling. BlueOak-1.0.0 and CC0-1.0 are allowed. One named exception: sharp's prebuilt libvips (LGPL-3.0, dynamically linked), reached only through the optional `@huggingface/transformers` embedder; it is outside the storage layer REQ-001 covers. | ✅ | 2026-10-24 |

### Phase 6 — Media ingestion (separate plan)

Out of scope here. Write `plan/feature-media-ingest-v1.md` after Phase 4, starting from section 4: photo EXIF, OCR, and CLIP vectors first; office files and audio after.

## 8. Alternatives

- **ALT-001**: SQLite (WAL) + FTS5 + sqlite-vec through `better-sqlite3` (MIT). No server, no `sudo`, one file to back up. Costs: the job bus becomes polling, approximate vector indexes are alpha, and web writes wait behind the daemon's long write transactions. Phases 0, 1, 4, and 5 stay the same; Phases 2 and 3 get simpler. Choose this if zero-ops matters more than photo-scale vector search.
- **ALT-002**: PGlite. Embedded Postgres with pgvector, but one session. Rejected until `pglite-socket` multiplexing is reliable (issue #1046).
- **ALT-003**: LadybugDB. Native Cypher with FTS and vectors, but one read-write process, and a young fork of an archived project.
- **ALT-004**: LanceDB as a side index for media only, if image counts reach the millions. Postgres stays the system of record.
- **ALT-005**: Apache AGE for Cypher on the same Postgres. Add it only if the MCP path tool needs more than three hops or pattern matching.
- **ALT-006**: Stay on SurrealDB. Legal for this use under the Additional Use Grant, and 3.x becomes Apache-2.0 on 2030-01-01. Costs: a non-OSI license until then, and a single-vendor file format.

## 9. Dependencies

- **DEP-001**: PostgreSQL 18 (`postgresql-18`, Ubuntu 26.04 main, PostgreSQL License).
- **DEP-002**: pgvector 0.8.x (`postgresql-18-pgvector`, PostgreSQL License). Ubuntu universe ships 0.8.1; with PGDG enabled apt installs PGDG's build (0.8.7 on 2026-10-24).
- **DEP-003**: pg_textsearch 1.5.x (`postgresql-18-pg-textsearch`, PGDG apt, PostgreSQL License). Required.
- **DEP-004**: `pg` npm driver (MIT).
- **DEP-005**: `unaccent` (PostgreSQL contrib, ships with the server).

## 10. Files

- **FILE-001**: `src/store/**` — new. The only place SQL lives.
- **FILE-002**: `src/store/pg/migrations/*.sql` — new.
- **FILE-003**: `src/core/graph.ts`, `src/core/queries.ts`, `src/core/backlog.ts`, `src/serve/data.ts`, `src/ingest/*.ts`, `src/patterns/*.ts`, `src/ops/maintenance.ts`, `src/rag/index.ts`, `src/mcp/server.ts`, `src/cli/index.ts` — call the store instead of `db.query`.
- **FILE-004**: `src/core/db.ts`, `src/core/schema.ts` — replaced by `src/store/index.ts` and migrations; deleted in Phase 5.
- **FILE-005**: `run.sh`, `install.sh`, `.env.example`, `README.md`, `doc/ARCHITECTURE.md`.
- **FILE-006**: `test/memory.test.mjs`, `test/golden-queries.txt`, `test/store-contract.test.mjs` (new).

## 11. Testing

- **TEST-001**: `fts_prep` unit cases: `canonicalRepo` → `canonical repo`, `MEM_DB_URL` → `mem db url`, `/home/me/dev/ai/graphdb/SPEC.md` keeps `graphdb` and `spec` as tokens, `v3.2.0` stays searchable.
- **TEST-002**: With `MEM_TEST_PG=true`, start a throwaway cluster (`initdb` in a temp dir, random socket dir) and run the store contract in `test/store-contract.test.mjs` against it. The contract covers every sub-store: sessions and content, search on all tables with project and tag filters, documents, commits, graph paths, backlog claim and status, patterns and prefs, the raw-session notification, pins, and backup and restore. With `MEM_TEST_SURREAL=true` the same contract runs on SurrealDB as a `todo`, because the outgoing engine misses parts of it: unstable prompt order, full-text hits that can miss a write made just before, late live notifications, and an import that does not bring back rows deleted after the export.
- **TEST-003**: Migration test: seed a temp SurrealDB with a fixture covering every table and relation, migrate, and assert REQ-006. In `test/store-contract.test.mjs`, run when both `MEM_TEST_PG` and `MEM_TEST_SURREAL` are set; the fixture includes an unlinked decision, which must be skipped and reported.
- **TEST-004**: Golden queries pass the D6 gates against the Phase 1 reference. camelCase queries that return nothing on SurrealDB (F1) are excluded from the gates.
- **TEST-005**: Job bus: insert a raw session and expect it enriched; stop the listener, insert, restart, and expect the sweep to enrich it (REQ-005). Covered by the contract's enrichment-subscriber step, which also checks that overlapping sweeps enrich a session once and that an `ingesting` session is left alone.
- **TEST-006**: Concurrency: run a file walk in the daemon while the web API claims and moves 50 backlog rows; no lock or serialization errors (REQ-004).
- **TEST-007**: Memory: RSS of the Postgres cluster after a full search pass, reported like the existing isolated RocksDB test.

## 12. Risks & Assumptions

- **RISK-001**: pg_textsearch is young (1.0 in April 2026) and is a hard dependency. The fast path relies on its documented ORDER BY form only (D5), not on the internal `bm25_get_current_score()`. Mitigation: pin the minor version in the installer. If it ever blocks, built-in `tsvector` with `ts_rank_cd` can replace it inside `src/store/pg/search.ts` without touching callers.
- **RISK-002**: Search ranking will shift, and the user will notice. Mitigation: the golden-query gate, and RRF in Phase 1 so the ranking change lands before the engine change.
- **RISK-003**: Phase 1 touches 110 call sites. Mitigation: it runs on SurrealDB with no behavior change, so the existing tests cover it before any Postgres code exists.
- **RISK-004**: Installing packages needs `sudo` once. Mitigation: the installer prints the commands and the runtime needs no root (user-owned cluster).
- **RISK-005**: Port 5432 clash with graphdb (CON-002).
- **ASSUMPTION-001**: memorcy stays single-user and local. Nothing in the design blocks a shared server later.
- **ASSUMPTION-002**: The Linux user and home path stay `/home/me`, as `RESTORE.md` already assumes for stored paths.

## 13. Decisions

Decided 2026-10-24:

- **D1**: Backend is PostgreSQL 18 + pgvector. SQLite (ALT-001) is not pursued.
- **D2**: pg_textsearch is required from the start (PGDG repository). No `tsvector` fallback path.
- **D3**: Media ingestion is a separate follow-up plan (Phase 6).
- **D4**: Hard cutover. No runtime dual-store window; rollback is the `pre-postgres` git tag plus the untouched RocksDB directory.
- **D5**: Search design from the spike (TASK-002, 2026-10-24, `spikes/pg-search/`):
  - `fts_prep` splits camelCase and turns punctuation into spaces, on both the indexed text and the query. It does not split letter/digit runs: graphdb's rule turned `e2e` into `e 2 e` and `bm25` into `bm 25`, and the one-character tokens swamped rankings.
  - Text search configuration `memorcy_text`: a copy of `simple` with `unaccent`, no stemming. `pg_textsearch` needs it schema-qualified: `text_config = 'public.memorcy_text'`.
  - Queries never select the `<@>` expression. pg_textsearch only reuses the index score for an ORDER BY key that is not in the select list; selecting it re-tokenizes every returned row, which took 265 ms for 50 documents against 1.2 ms. The store takes rank order from the index and merges by Reciprocal Rank Fusion with K = 60. That covers document title and content, which get separate indexes, and cross-table merging (CON-004).
  - The index scan returns only matching rows, and a project filter runs inside the scan (it grows its batch until LIMIT fills), so F2 is fixed without extra work. Correction from Phase 2: with a `project` index the planner can pick that index for a selective filter and sort every row of the project, non-matches included. Each query therefore also filters on `<@> … < 0` (matching rows score below zero). This costs 3 ms instead of 0.2 ms on the index path, and keeps results correct on every plan.
- **D6**: TEST-004 gates, measured against the Phase 1 reference: mean per-table top-10 overlap ≥ 0.70, and the Postgres first result in the reference top 3 for ≥ 70% of (query, table) pairs. A reviewer reads the list of first-place misses that `compare.ts` prints with `SPIKE_MISSES=1`. Spike result: overlap 0.74 (session 0.82, prompt 0.65, document 0.58, decision 0.83, commit 0.82) and first result in top 3 for 104 of 136 pairs (76%). Reviewed by hand, about 10 of the 32 misses were better on Postgres, about 13 equivalent, and about 6 worse.

Spike measurements on the live corpus (466 sessions, 30k prompts, 7.7k documents, 1.7k decisions, 3.3k commits):

| Measure | SurrealDB 3.2 | PostgreSQL 18.6 + pg_textsearch 1.5.1 |
|---|---|---|
| One search over all five tables | ~250 ms (180 searches in 45.7 s) | p50 5 ms, p95 8 ms |
| Data on disk | 213 MB | 85 MB (search tables, BM25 indexes 20 MB) |
| Load and index from scratch | — | 3.5 s load, 22 s index build |

Findings from the baseline (TASK-001, 2026-10-24):

- **F1**: camelCase queries match nothing on SurrealDB. `canonicalRepo` returns zero hits: the index splits it into `canonical` and `repo`, but `terms()` in `src/core/queries.ts` lowercases the query into one token. The Postgres store runs `fts_prep` on both sides, so these queries are excluded from TEST-004 and counted as fixes.
- **F2**: project-scoped searches lose most prompt and decision hits, because the project filter runs after the per-table top-N cut. `@home-me-ai-acme-db llm budget` returns one result. Postgres filters in SQL, so overlap for scoped queries is reported but not gated.
- **F3**: `cfg.dataDir` ignored `MEM_DATA_DIR`, so `backup` wrote to `~/.local/share/memorcy` instead of the configured directory. Fixed in `src/core/config.ts`.
