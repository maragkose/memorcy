---
goal: Keep a compressed, deduplicated, point-in-time copy of every AI session store (Cursor, Copilot, Claude) so nothing is lost when the tools delete or rewrite it
date_created: 2026-10-25
status: 'Completed'
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-brightgreen)

memorcy indexes sessions into Postgres, but the index is not the source. It keeps prompts, summaries, files, and commands; it drops tool output, attachments, checkpoints, and everything in the tools' SQLite stores. When Cursor prunes old chats, a project folder is removed, or a tool rewrites its database, the original is gone.

This plan adds an **archive**: the daemon snapshots the raw session files and databases as they are, compressed and deduplicated, and never forgets a file just because the source deleted it. Any snapshot can be restored byte for byte, either one session or everything.

## 1. What is on disk today (measured 2026-10-25)

| Tool | Path | Content | Size |
|------|------|---------|------|
| Cursor | `~/.cursor/projects/*/agent-transcripts/**/*.jsonl` | agent transcripts (1,716 files); what memorcy ingests | 104 MB |
| Cursor | `~/.cursor/projects/*/{repo.json,agent-tools/*.txt,terminals/*}` | project→repo map, tool outputs referenced by transcripts, terminal captures | ~70 MB |
| Cursor | `~/.cursor/chats/<hash>/<uuid>/{store.db,meta.json}` | agent chat stores (420 SQLite files; median 1.8 MB, largest 793 MB), title and timestamps in `meta.json` | 4.9 GB |
| Cursor | `~/.config/Cursor/User/globalStorage/state.vscdb` | IDE chat state: `composerData`, `bubbleId`, `agentKv`, `checkpointId` keys in `cursorDiskKV` | 206 MB |
| Cursor | `~/.config/Cursor/User/workspaceStorage/*/{state.vscdb,workspace.json}` | per-workspace state and the workspace→folder map | <1 MB |
| Cursor | `~/.cursor/plans/`, `~/.cursor/ai-tracking/` | plan files, AI code tracking DB | 5 MB |
| Copilot CLI | `~/.copilot/session-state/<uuid>/{events.jsonl,workspace.yaml,vscode.metadata.json,checkpoints/,files/,rewind-snapshots/}` | 117 sessions with event logs and file snapshots | 300 MB |
| Copilot CLI | `~/.copilot/session-store.db` | session index, turns, full-text search (SQLite) | 2.5 MB |
| VS Code Copilot Chat | `~/.config/Code/User/workspaceStorage/*/chatSessions/*`, `globalStorage/github.copilot-chat/` | chat sessions per workspace (57 files) | small |
| Claude Code | `~/.claude/projects/**/*.jsonl`, `history.jsonl`, `todos/` | 6 transcripts | 1.4 MB |

About 5.8 GB raw. zstd level 19 compresses a Cursor `store.db` 33× and transcripts 9×, so a first full archive is expected at 200–400 MB. Churn is concentrated: 14 chat databases changed in the last two days, and the largest ones grow in place.

## 2. Design

### Storage format

A content-addressed store under `$MEM_ARCHIVE_DIR` (default `$MEM_DATA_DIR/archive`), with no external tool:

```text
archive/
  chunks/ab/abcdef….zst     zstd-compressed chunk, named by the SHA-256 of its uncompressed bytes
  snapshots/2026-10-25T10-00-00Z.json.zst   manifest: every file in this snapshot
  index.json                format version, chunking parameters
```

- **Chunking**: files are split with content-defined chunking (FastCDC, average 1 MiB, min 256 KiB, max 4 MiB). A growing SQLite file or JSONL file changes few chunks between snapshots, so a 793 MB database that gained a page costs a few MB, not 793.
- **Compression**: per chunk with Node's built-in `zlib.zstdCompress` (Node ≥ 22.15), level 9 by default (`MEM_ARCHIVE_LEVEL`). Measured per 1 MiB chunk of a Cursor `store.db`: level 9 runs at 300 MB/s with ratio 12.6, level 19 at 14 MB/s with ratio 13.2, so 19 buys ~5% for ~20× the CPU (the first real run took 11 minutes at 19 and 57 s at 9).
- **Manifest** per snapshot: for each file, its source (`cursor`, `copilot`, `vscode-copilot`, `claude`), path relative to the source root, size, mtime, mode, SHA-256 of the whole file, and its chunk list. A file deleted at the source stays in older manifests and is flagged `deleted_at` in the catalog (below).
- **Writes are crash-safe**: chunks are written to a temp name and renamed; the manifest is written last. A half-finished snapshot leaves only unreferenced chunks, which `archive gc` removes.

### Consistent SQLite copies

Copying a live SQLite file with `cp` can capture a torn state (the tool may be mid-write, with a `-wal` file holding recent pages). Each `*.db` / `*.vscdb` is first copied with SQLite's own snapshot, `VACUUM INTO '<tmp>'` through `node:sqlite` opened read-only, which yields one consistent, compacted file including committed WAL pages. That temp file is what gets chunked. If the database is locked past a timeout, the file is retried on the next run and reported.

### When it runs

- On a daemon timer (`MEM_ARCHIVE_INTERVAL_MS`, default 1 hour), in the existing serial maintenance queue.
- A run is cheap when nothing changed: files whose size and mtime match the previous manifest reuse its entry without reading.
- `memorcy archive now` runs one immediately.

### Catalog in Postgres

Tables `archive_snapshot` (id, taken_at, files, bytes_raw, bytes_stored) and `archive_file` (source, path, first_seen, last_seen, deleted_at, last_hash, session_key). `session_key` links a file to a memorcy session when the path identifies one (Cursor transcript uuid, Copilot session uuid, Claude transcript), so the UI can show "archived" and "deleted at source" on a session and offer restore. The chunk store is the source of truth; the catalog can be rebuilt from manifests (`archive reindex`).

### Restore

- `memorcy archive list [--source s] [--deleted] [--session <key>]`: files and their snapshot history.
- `memorcy archive restore --session <key> | --path <glob> [--at <time>] [--to <dir>]`: writes files to `--to` (default `$MEM_DATA_DIR/restore/<time>/`), never over the live tool directories unless `--in-place` is given and the target does not exist.
- `memorcy archive restore --all --at <time> --to <dir>`: a full tree for disaster recovery.
- `memorcy archive verify`: re-hashes every chunk referenced by the newest snapshot (or `--all`).

### Retention

Default: keep every snapshot for 7 days, then one per day for 90 days, then one per month forever. A file that existed in any kept snapshot stays restorable, so deleted sessions survive. `memorcy archive prune` applies the policy; `archive gc` drops chunks no manifest references. Retention never runs automatically on chunks referenced by the newest snapshot.

### Readable archive

The archive is the raw layer; Postgres is the searchable layer. Nothing is searched inside the archive: Cursor's `store.db` is content-addressed blobs (JSON messages, full tool results of 500 KB+, binary tree nodes), so any use needs a parser regardless of compression. To let parsers treat archived and live files alike, `src/archive/read.ts` exposes:

- `findFile(source, path, { at? })`: the newest entry for that file at or before `at`, including files deleted at the source.
- `readFile(entry)`: an async stream of the original bytes (chunks decompressed and hash-checked on the fly).
- `materialize(entry, dir)`: writes the file to a temp path, for readers that need a real file (SQLite).

### Follow-up: rich ingestion (separate plan)

Today memorcy ingests only user and assistant text from Cursor transcripts; the transcripts record tool calls but not their results. Those, plus Copilot CLI events and VS Code Copilot chats, are the material for more search and inference. A follow-up plan, `plan/feature-rich-ingest-v1.md`, parses them into Postgres with size caps (an excerpt of each tool result, the full text left in the archive behind a pointer the UI can open), reading through the readable archive so deleted sessions are ingested too.

### Re-ingest from the archive

A session whose source file is gone can be re-ingested from the archive (`memorcy archive reingest --session <key>`), so a lost project folder does not mean a lost memory. Reading Cursor's `store.db` chats for ingestion is a separate adapter task (already a TODO in `src/adapters/cursor.ts`); the archive keeps the raw files until then.

## 3. Requirements & Constraints

- **REQ-001**: Every file in the source list (section 1) is captured byte-for-byte, SQLite files as consistent snapshots.
- **REQ-002**: A file deleted or rewritten at the source remains restorable from every snapshot that contained it, subject only to retention, which always keeps at least one copy of every file ever seen.
- **REQ-003**: An unchanged run reads no file contents and finishes in seconds.
- **REQ-004**: Archive size for today's data stays under 500 MB after the first run; a day of normal use adds under 50 MB.
- **REQ-005**: The archive never writes into a tool's directory except on an explicit `restore --in-place`.
- **REQ-006**: Sources and exclusions are configurable (`MEM_ARCHIVE_SOURCES`, `MEM_ARCHIVE_EXCLUDE`); missing sources are skipped silently.
- **REQ-007**: `memorcy backup` keeps covering Postgres only (the catalog included). The archive is large and already compressed, so the README tells users to copy `$MEM_ARCHIVE_DIR` or point it at another disk.
- **CON-001**: No new runtime dependency: Node built-ins (`zlib` zstd, `crypto`, `node:sqlite`) and Postgres only. FastCDC is about 60 lines.
- **CON-002**: The archive holds secrets the tools captured (tokens in transcripts, file contents). Permissions are 0700 on the directory, 0600 on files. Encryption is out of scope for v1 (ALT-003).
- **CON-003**: Archiving must not slow the tools: SQLite snapshots open read-only, and a locked database is skipped, never waited on indefinitely.

## 4. Implementation Steps

### Phase 1 — Chunk store and snapshots

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | `src/archive/cdc.ts`: FastCDC with fixed gear table; tests for boundary stability (an insert near the start changes only nearby chunks). | ✅ | 2026-10-25 |
| TASK-002 | `src/archive/store.ts`: chunk write (hash, zstd, temp+rename, skip if present), read, verify; manifest write and read; `index.json` versioning. | ✅ | 2026-10-25 |
| TASK-003 | `src/archive/sources.ts`: the source table from section 1 as data (root, include globs, exclude globs, `sqlite` flag, `sessionKey(path)`), with config overrides. | ✅ | 2026-10-25 |
| TASK-004 | `src/archive/snapshot.ts`: walk sources, reuse unchanged entries by size+mtime, `VACUUM INTO` for SQLite files, chunk and store, write the manifest, return stats. | ✅ | 2026-10-25 |
| TASK-005 | CLI: `archive now`, `archive list`, `archive verify`. | ✅ | 2026-10-25 |

### Phase 2 — Catalog, restore, retention

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-006 | Migration `005_archive.sql` (`archive_snapshot`, `archive_file`); store methods behind the Store interface; update the catalog after each snapshot, setting `deleted_at` for files missing from it. `archive reindex` rebuilds from manifests. | ✅ | 2026-10-25 |
| TASK-007 | `archive restore` (session, path glob, all; `--at`, `--to`, `--in-place`). | ✅ | 2026-10-25 |
| TASK-008 | `archive prune` with the retention policy and `archive gc`; dry-run by default, `--apply` to delete. | ✅ | 2026-10-25 |
| TASK-008b | Readable archive (`findFile`, `readFile`, `materialize`); `restore` is built on it. | ✅ | 2026-10-25 |

### Phase 3 — Daemon and UI

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-009 | Daemon timer in the maintenance queue; first run logs progress (it reads ~5.8 GB once). | ✅ | 2026-10-25 |
| TASK-010 | Web UI: session panel shows archive status (snapshots, "deleted at source") with a restore action; a Settings section shows archive size, last run, and sources. | ✅ | 2026-10-25 |
| TASK-011 | `archive reingest --session <key>`: restore to a temp dir and run the adapter on it. | ✅ Done in the rich-ingest plan (TASK-009) as `memorcy reingest --session <key> [--at <time>]` and `--deleted` | 2026-10-26 |

### Phase 4 — Verification and docs

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-012 | Tests: round trip (snapshot, delete source, restore, byte-identical); SQLite snapshot of a database being written by another process; unchanged-run timing; prune keeps one copy of every file. | ✅ | 2026-10-25 |
| TASK-013 | Real-data rehearsal: first run on this machine, report time and size against REQ-004; restore one Cursor chat DB and one transcript and open them. | ✅ | 2026-10-25 |
| TASK-014 | README and ARCHITECTURE sections; packaging plan picks up nothing new (no dependency). | ✅ | 2026-10-25 |

### Results (2026-10-25)

- First run: 5,542 files, 5.6 GB, stored as 543 MB (6,964 chunks) in 57 s, peak RSS 317 MB. REQ-004 is missed by 9%: per-chunk compression cannot match the whole-file ratios measured in section 1.
- Next run: 0.8 s; only the live chat was re-read, and its 62 MB database added 0.5 MB.
- Restoring a real session gave a chat database that passes `integrity_check` and a byte-identical transcript.
- Deviations: SQLite files with nothing in their WAL or journal are copied byte for byte, because opening them read-only left empty `-wal`/`-shm` files beside the tool's database (the first rehearsal created 333; removed). The daemon runs snapshots outside the maintenance queue so a long run never delays sync, and applies retention once a day. `archive gc` is part of `prune --apply`.
- TASK-011 (`reingest`) was built in the rich-ingestion plan as a top-level `memorcy reingest` command rather than `archive reingest`. `src/ingest/reingest.ts` restores the session's archived files to a temp tree laid out like the tool's own directories and runs the normal adapter on it. `test/copilot-ingest.test.mjs` covers sessions deleted at the source, temp cleanup, and an unknown key.

## 5. Alternatives

- **ALT-001**: restic (BSD-2) or borg (BSD-3). Mature, deduplicating, encrypted. Costs an external binary to install and bundle, a repository password to manage, and shelling out for every list and restore; session-level restore and the UI would still need a catalog. Kept as the fallback if the built-in store proves fragile.
- **ALT-002**: Plain `tar.zst` per run. Simple, but every run stores the full 4.9 GB of chat databases again (about 300 MB compressed per run).
- **ALT-003**: Encrypt chunks (age, or AES-GCM with a key in the OS keyring). Worth it when the archive goes to a shared or removable disk; deferred to v2.
- **ALT-004**: Store raw files in Postgres (`bytea`/large objects). Bloats the database and its backups; no deduplication.

## 6. Open questions

- **Q1**: Archive location. Default `$MEM_DATA_DIR/archive` on the same disk protects against tools deleting data, not against disk loss. Point `MEM_ARCHIVE_DIR` at a second disk?
- **Q2**: Copilot `checkpoints/` and `rewind-snapshots/` are copies of your workspace files (110 MB in one session), not chat. Included by default for "everything intact"; exclude to save space?
- **Q3**: Retention: is "forever monthly, plus every file ever seen" the right default, or should old snapshots expire entirely after a year?

## 7. Risks

- **RISK-001**: Tools change their storage layout. Mitigation: sources are data, unknown files under a source root are still archived (glob-based), and a missing root is skipped.
- **RISK-002**: `VACUUM INTO` on the 793 MB database needs that much temp space and some seconds each time it changes. Mitigation: temp files go under `$MEM_ARCHIVE_DIR/tmp` on the same disk; size+mtime short-circuit keeps it to changed files.
- **RISK-003**: A bug in the chunk store makes the archive unreadable when needed. Mitigation: `archive verify` after each run on new chunks, round-trip tests, and a format documented in `index.json`.
