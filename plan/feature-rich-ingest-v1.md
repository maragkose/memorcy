---
goal: Ingest what the AI tools record beyond chat text (tool calls and their results, full histories, Copilot CLI and VS Code Copilot sessions) into Postgres, reading through the session archive so deleted sessions count too
date_created: 2026-10-25
status: 'In progress'
---

# Introduction

![Status: In progress](https://img.shields.io/badge/status-In%20progress-yellow)

memorcy ingests user and assistant text from Cursor transcripts, plus the shell commands and file paths it can spot in them. The tools record much more. Cursor's chat databases hold every tool call with its full result; Copilot CLI and VS Code Copilot Chat sessions are not ingested at all. The session archive (`plan/feature-session-archive-v1.md`) now keeps all of this raw. This plan parses it into Postgres, so it can be searched, linked, and used for inference, with pointers back to the archive for anything too large to store.

## 1. What the sources contain (measured 2026-10-25)

### Cursor chat databases: `~/.cursor/chats/<hash>/<uuid>/store.db`

- 477 chats, 5.2 GB. 421 have a `store.db`; only 4 of those have no agent transcript (an earlier count of 65 included chat folders with no database). None of the 4 has `cwd` in `meta.json`.
- Table `blobs(id TEXT PRIMARY KEY, data BLOB)`, content-addressed (id = SHA-256 of data). Two kinds of blob:
  - **JSON messages** with `role` `system`, `user`, `assistant` or `tool`. Assistant `content` is a list of parts: `text`, `reasoning` (usually empty text plus a signature), `tool-call` (`toolCallId`, `toolName`, `args`). Tool messages carry `tool-result` parts (`toolCallId`, `toolName`, `result`, sometimes `isError`) and `providerOptions.cursor.highLevelToolCallResult` with structured output.
  - **Protobuf tree nodes**. Field 1 repeats 32-byte message ids: the conversation as the model saw it at one step. Other fields hold the workspace URI (9), touched file paths (18), file-content references (15), subagent ids (38), and a creation timestamp in ms (26).
- Table `meta`: key `0` is hex-encoded JSON with `agentId`, `latestRootBlobId`, `name`, `createdAt`, `mode`, `lastUsedModel`.
- `meta.json` beside it: `title`, `createdAtMs`, `updatedAtMs`, `cwd`.
- One 62 MB chat had 1,536 JSON messages and 1,129 tree nodes. The latest root lists only 156 messages (the context after summaries), but the union of all roots reaches all 1,536, so the full history is recoverable.
- Sample of 25 chats (241 MB): 3,065 tool calls, 6.6 MB of results. Median result 697 bytes, 90th percentile 5.6 KB, largest about 1.1 MB (file reads). Scaled up: about 66,000 tool calls and 140 MB of result text.
- Tool mix in one chat: Shell 327, StrReplace 265, Read 175, Write 78, Grep 74, then MCP calls, Glob, AskQuestion.

### Copilot CLI: `~/.copilot/session-state/<uuid>/`

- 117 sessions; 74 have `events.jsonl` (104 MB, 44,566 events); also `workspace.yaml`, `session.db` (27), `checkpoints/`, `files/`, `research/`.
- Event types that matter: `session.start` (cwd, git root, branch, version), `user.message` (`content`; `transformedContent` adds injected context), `assistant.message` (`content`, `toolRequests`), `tool.execution_start` / `tool.execution_complete` (`toolCallId`, `toolName`, `arguments`, `success`, `result.content`, `result.detailedContent`), `session.compaction_*`, `subagent.*`, `session.model_change`, `abort`. Every event has `id`, `parentId` and `timestamp`.
- Tool calls: 9,197 started, 9,035 completed.

### VS Code Copilot Chat: `~/.config/Code/User/workspaceStorage/<ws>/chatSessions/<id>.json`

- 57 files across 7 workspaces; the largest is 53 MB with 168 requests. `workspace.json` beside them maps the workspace to its folder.
- Each session has `sessionId`, `creationDate`, `lastMessageDate`, `customTitle`, and `requests[]`. Each request has `message.text`, `timestamp`, `modelId`, and `response[]`: markdown parts (`value`) mixed with `toolInvocationSerialized` parts (tool name, invocation message, result details).

### What memorcy stores today

- `session`, `prompt(role, text, ts, seq)` with a BM25 index, `command` + `ran`, `file` + `touched`, `decision`, enrichment summaries.
- Cursor commands and files come from transcript `tool_use` payloads and path regexes. `scrubCommand` (`src/core/graph.ts`) strips `KEY=`/`--token` style secrets from commands only.

## 2. Design

### One parsed form for every tool

Each parser turns a source into the existing `RawEvent` stream plus one new kind:

- `prompt` / `response`: chat text, as today.
- `tool`: one tool call with `name`, `args`, `result` (text), `isError`, `ts`, and a `ref` back to the original (below).

The ingest pipeline keeps deriving `ran` and `touched` edges, but from structured tool calls instead of regexes: Shell-like tools give commands; Read, Write, StrReplace, Edit, `view`, `edit`, `create` give files with the operation. Tool-name mapping is a table per tool, not code paths.

### Storage

New table `tool_call`:

| Column | Notes |
|--------|-------|
| `id` | `<session key>::<toolCallId>` |
| `session_id` | references `session`, cascade delete |
| `seq` | order within the session |
| `ts` | when known |
| `tool` | normalized name (`shell`, `read`, `edit`, `write`, `search`, `mcp:<server>/<tool>`, …) |
| `name` | the tool's own name |
| `args` | jsonb, strings capped at 2 KB each |
| `result` | text, scrubbed, capped at `MEM_RICH_RESULT_BYTES` (default 8 KB, head and tail kept, elided middle marked) |
| `result_bytes` | full size before capping |
| `is_error` | boolean |
| `ref` | jsonb pointer to the original: `{source, path, blob}` for Cursor, `{source, path, line}` for JSONL, `{source, path, request, part}` for VS Code |

- BM25 index on `fts_prep(name || args text || result)`; tool calls join hybrid search as a new hit type, with filters by tool and project.
- Expected size: 66,000 Cursor and 9,000 Copilot calls; with 8 KB caps, roughly 120 MB of text plus indexes. The cap covers 90% of results whole.

### Full Cursor history and transcript-less chats

- The Cursor parser reads `store.db` first and the transcript second. Message order comes from the tree: walk every root from `meta.latestRootBlobId` back through earlier roots, and merge their message lists in order of first appearance. Messages before a summary are kept, so `prompt` gets the full conversation instead of the trimmed transcript view.
- Chats without a transcript become sessions. Project comes from `meta.json.cwd` or tree field 9 (workspace URI), title from `meta.json.title`.
- Sessions found in both sources merge by key (`cursor::<uuid>`). Prompts from the transcript and the database are deduplicated on role plus normalized text.
- Tree decoding is a minimal protobuf reader (varints and length-delimited fields, about 40 lines) with fixtures, so a format change fails a test instead of silently dropping data.

### Copilot CLI and VS Code Copilot Chat adapters

- **Copilot CLI** (`copilot::<uuid>`): `session.start` gives project (git root, then cwd) and start time; `user.message.content` (not `transformedContent`) and `assistant.message.content` become prompts; `tool.execution_start` + `_complete` pair into tool calls by `toolCallId`. Compactions, model changes and aborts become session metadata. A live tail (append-only JSONL) reuses the Cursor adapter's offset tracking.
- **VS Code Copilot Chat** (`vscode-copilot::<id>`): project from the workspace's `workspace.json`; each request gives a user prompt, the joined markdown parts give the assistant response, and `toolInvocationSerialized` parts give tool calls. Files are rewritten whole, so changes are detected by mtime and the session is re-ingested.
- Both register in `src/adapters/registry.ts`, which today always builds every adapter. `MEM_INGEST_SOURCES` (next section) turns each one on or off.

### Configuration

| Setting | Default | Meaning |
|---------|---------|---------|
| `MEM_INGEST_SOURCES` | empty (all) | Comma list of session adapters to run: `cursor`, `copilot`, `vscode-copilot`, `claude`. |
| `MEM_RICH_RESULT_BYTES` | `8192` | Cap on stored tool-result text; `0` stores results whole (ALT-001). |

How `MEM_INGEST_SOURCES` behaves:

- **Scope.** It covers session adapters only. Notes, the files index and git keep their own switches (`MEM_NOTES`, `MEM_FILES`, `MEM_GIT`).
- **Where it applies.** It applies everywhere sessions are read: daemon discovery and live watch, `backfill`, and `reingest`. A disabled adapter is never constructed, so it doesn't scan its directory or open any file.
- **Explicit commands still run.** `backfill --tool <id>` and `reingest --session <key>` run that adapter once even when it is disabled, and say so in their output.
- **Unknown ids.** An unknown id stops startup with the list of known ids, as `MEM_ARCHIVE_SOURCES` does. `claude` is accepted, but its adapter is still a stub that finds nothing.
- **Turning one off keeps the data.** Sessions already ingested stay searchable. Removing them is a separate step: `memorcy prune-sessions --tool <id>`, which needs a new `--tool` flag.
- **Independent of the archive.** An adapter that is off still has its raw files archived under `MEM_ARCHIVE_SOURCES`, so turning it back on later can backfill from the archive, including sessions deleted in between. The two lists use different ids: archive sources are per directory (`cursor-chats`, `copilot-cli`, …), adapters are per tool.
- **No restart needed.** The setting joins the keys the web UI may edit (`INGEST_ENV_KEYS` in `src/core/config.ts`). Settings gets one checkbox per adapter, and the daemon rereads it before each sync, so a change applies on the next poll.
- **Visibility.** `memorcy doctor` and `./run.sh status` list each adapter as on, off, or stub, with its session count.

### Reading through the archive

- Parsers take a `SourceFile`: a live path, or an archived entry opened with `ArchiveReader` (`readFile` for JSONL, `materialize` to a temp file for SQLite). Live files win when both exist.
- `memorcy reingest --session <key> [--at <time>]` re-parses one session from the archive. `memorcy reingest --deleted` ingests every session whose files are gone at the source but still archived (`archive_file.deleted_at`). This completes TASK-011 of the archive plan.
- Live Cursor databases are read without opening them in place: an idle one is copied first (the archive's lesson: a read-only open leaves `-wal`/`-shm` files), a busy one through `VACUUM INTO` to a temp file.

### Full results on demand

- `GET /api/tool-call/<id>/result` returns the full original. For Cursor it opens the newest archived `store.db` (blobs are append-only, so a later copy still holds an earlier blob), falling back to older snapshots, and reads the blob by id. For JSONL and VS Code it reads the archived file and extracts the event or part.
- The session panel shows a tool-call timeline (tool, short args, excerpt, error badge) with "show full" for truncated results.

### Secret handling

- Tool results contain environment dumps, config files and tokens. A shared `scrubSecrets` (extending `scrubCommand`) runs on prompts, args and results before storage: `KEY=value` style assignments, bearer and basic auth headers, private key blocks, and high-entropy tokens with known prefixes (`ghp_`, `glpat-`, `sk-`, `xox`, AWS key ids).
- The archive itself stays unscrubbed (it is the faithful copy). The full-result endpoint scrubs on the way out unless `?raw=1` is passed from the local machine.

## 3. Requirements & Constraints

- **REQ-001**: Every tool call in Cursor chat databases, Copilot CLI events, and VS Code chat sessions is stored once, linked to its session, in order.
- **REQ-002**: Cursor sessions include messages from before context summaries; chats without a transcript appear as sessions.
- **REQ-003**: Commands and files derived from tool calls replace regex extraction where both exist; existing `ran`/`touched` counts do not drop on re-ingest.
- **REQ-004**: Search finds a tool result by its content (for example an error message from a failed build) and shows the session it came from.
- **REQ-005**: Sessions deleted at the source can be ingested from the archive with no manual restore.
- **REQ-006**: A full backfill of today's data finishes in under 10 minutes; Postgres grows by under 300 MB.
- **REQ-007**: Re-running ingest is idempotent: same rows, no duplicates.
- **REQ-008**: Each session adapter can be turned on or off with `MEM_INGEST_SOURCES`, from `.env` or the Settings panel, without a restart. Turning one off stops all reading of that tool's files and leaves its ingested sessions in place.
- **CON-001**: No new dependency: the protobuf reader, JSONL and JSON parsing use built-ins.
- **CON-002**: Live tool files are never opened in a way that leaves files behind or blocks the tool.
- **CON-003**: Stored text is scrubbed; the raw form stays only in the archive.

## 4. Implementation Steps

### Phase 1 — Cursor chat databases

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | `src/adapters/cursor/protobuf.ts` (minimal reader) and `tree.ts` (roots, ordered message ids); fixtures cut from a real database with the content replaced. | ✅ Done; the tree merge lives in `chatdb.ts` (`mergeOrder`) instead of a separate `tree.ts`, and fixtures are generated by the test rather than cut from a real database. | 2026-10-25 |
| TASK-002 | `src/adapters/cursor/chatdb.ts`: messages, tool calls with results, metadata; safe open (copy or `VACUUM INTO`). | ✅ Done; idle databases are opened `immutable=1`, busy ones copied with `VACUUM INTO` (`src/core/sqlite.ts`, shared with the archive). | 2026-10-25 |
| TASK-003 | Migration `006_tool_call.sql` (table, BM25 index); `ToolCallStore` in the Store interface and `src/store/pg`. | ✅ Done. | 2026-10-25 |
| TASK-004 | Ingest: merge database and transcript per session, derive `ran`/`touched` from tool calls through a per-tool mapping table, scrub. | ✅ Done; prompts are scrubbed too. | 2026-10-25 |
| TASK-005 | `scrubSecrets` in `src/core/graph.ts` with tests on real-looking samples. | ✅ Done. | 2026-10-25 |

### Phase 2 — Copilot CLI and VS Code

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-006 | `src/adapters/copilot.ts`: discover, parse `events.jsonl`, live tail. | ✅ Done; no live tail: the daemon already polls every minute and re-ingests a changed session whole, as it does for Cursor. Old-format sessions (`session-state/<uuid>.jsonl`, no working directory) take their project from the touched files. | 2026-10-25 |
| TASK-007 | `src/adapters/vscode-copilot.ts`: discover chat sessions, parse requests and tool invocations, whole-file re-ingest on change. | ✅ Done; `.json` and the newer `.jsonl` mutation log. VS Code keeps no tool arguments or results apart from search hits, so calls carry the command, the files and the tool's own message. | 2026-10-25 |
| TASK-008 | Tool-name mapping tables for both; project resolution through `canonicalRepo`. | ✅ Done; projects use the Cursor slug of the git root (then cwd) so one repo is one project across tools. `canonicalRepo` is left to the read side as before. | 2026-10-25 |
| TASK-008b | `MEM_INGEST_SOURCES`: config parsing with unknown-id check, registry builds only enabled adapters, daemon rereads it each sync, `--tool` override for `backfill`/`reingest`, `prune-sessions --tool`, Settings checkboxes, `doctor` and `status` output, `.env.example` entry, test that a disabled adapter opens no files. | ✅ Done; empty means all, `none` means none. `memorcy adapters` and `./run.sh status` list each adapter as on, off or stub. | 2026-10-25 |

### Phase 3 — Archive, search, UI

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-009 | `SourceFile` abstraction (live or archived); `memorcy reingest --session` and `--deleted`. | ✅ Done; no `SourceFile` type: `src/ingest/reingest.ts` writes the session's archived files into a temp tree laid out like the tool's directories and runs the normal adapter on it, so refs stay relative to the source root. `--session` reads live files unless `--at` is given or the session is gone. `--deleted` skips sessions already stored unless `--force`. Old Copilot CLI files (`session-state/<uuid>.jsonl`) now get a session key in the catalog. | 2026-10-25 |
| TASK-010 | Hybrid search includes tool calls (`kind: tool`), with `--tool` filter in CLI and MCP. | ✅ Done; BM25 only (vector rows are sessions and documents). Migration 008 copies the session project onto `tool_call` for the project filter. The web search opens the session of a tool-call hit. | 2026-10-25 |
| TASK-011 | `GET /api/tool-call/<id>/result` from the archive; session panel tool-call timeline with "show full". | ✅ Done; the endpoint re-reads the session through its adapter (live files first, then the archive, as `reingest` does) and returns the call's result scrubbed. There is no `?raw=1`. `GET /api/tool-calls?session=` pages the timeline with 600-character excerpts and a `truncated` flag taken from the cut marker. The largest result today is 120 KB. | 2026-10-25 |
| TASK-012 | Enrichment and pattern inference see tool calls (error rates per tool, frequent failing commands) behind a flag. | ✅ Done behind `MEM_PATTERNS_TOOLS` (off). A call failed when the tool reported an error or a shell result shows a non-zero exit code (Cursor `Exit code: N`, Copilot CLI `<exited with exit code N>`). VS Code keeps no results, so its calls never count as failed. Shell lines group by the step that decides the exit code, and commands whose non-zero exit means "no match" (`grep`, `ls`, a pipe into `grep`) are skipped. A command becomes a "Known trap" at 5 failures and 20% of runs, another tool kind at 10 failures and 5%, with the error behind at least 30% of failures. The score is min(1, 2 × rate) × min(1, failures / 10) × recency, so a common command with a modest failure rate does not crowd the digest. On today's data, for example stale searches of `/home/me/ai/graphdb` after the repo moved. LLM summaries get the failed calls. | 2026-10-25 |

### Phase 4 — Verification and docs

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-013 | Tests: tree ordering across summaries, tool-call pairing, idempotent re-ingest, scrubbing, archive-only session ingest. | ✅ Done; each is covered in `test/rich-ingest.test.mjs` and `test/copilot-ingest.test.mjs`. The idempotence test also checks that a repeat ingest rewrites no tool-call row. | 2026-10-25 |
| TASK-014 | Real-data backfill: time and Postgres growth against REQ-006; spot-check search for a known build error. | ✅ Done; see Phase 4 results. Meeting the growth limit needed a fix: BM25 indexes keep deleted rows. | 2026-10-25 |
| TASK-015 | README and ARCHITECTURE sections. | ✅ Done; README "Tool calls" section and configuration rows, ARCHITECTURE data model, adapters, indexes, enrichment and archive. | 2026-10-25 |

### Phase 1 results (2026-10-25)

- Full Cursor backfill on real data: 471 sessions (4 of them chat-only), 57,972 tool calls in 401 sessions, 94 MB of stored result text at the 8 KB cap, 1,096 calls flagged as errors. 3.5 to 7 minutes depending on how much enrichment had to rerun. Postgres grew from 399 MB to 584 MB. Both are within REQ-006.
- `touched` now records read/edit/write/delete from tool calls (7,380 reads, 2,351 edits, 2,234 writes, 64 deletes) next to the text-mention ops.
- No `-wal`/`-shm` files were created in `~/.cursor/chats`.
- Found and fixed along the way: a chat moved between workspaces leaves a transcript under the same uuid in each project folder (12 chats); the newest one now wins instead of the last one read. Lone UTF-16 surrogates (an emoji cut in half) are replaced before reaching `jsonb`. The previous database also held 6,576 empty assistant prompts from an older ingest; they are gone after the re-ingest.

### Phase 2 results (2026-10-25)

- Copilot CLI: 96 sessions (74 current, 22 old format), 6,486 prompts, 13,294 tool calls (267 errors), 16 MB of stored results, 5,662 commands. 8 sessions keep project `unknown`; all are one-line greetings with no tool calls.
- VS Code Copilot Chat: 57 sessions, 1,730 prompts, 6,930 tool calls, 1,515 commands.
- Both backfills together took 2.5 minutes. Postgres grew 7 MB, reusing space freed by the Phase 1 re-ingest.
- A first parse of all VS Code sessions takes about 3 seconds (258 MB of JSON); after that, discovery reads metadata from a cache keyed by file and mtime.
- 109 sessions across the two tools land in `home-me-kvstore`, next to the Cursor sessions of the same repo.

### Phase 3 results (2026-10-25)

- Search finds "Could NOT find OpenSSL" in three sessions across Cursor and Copilot CLI in about 0.1 s, filtered to shell calls. Migration 008 (project on `tool_call`) took 36 s on 78k rows, longer than `run.sh` waited for the web server, so `run.sh` now applies migrations before it starts the daemon or web server.
- A real Cursor session re-ingested from the archive gave the same 9 tool calls, 9 prompts, project and refs as the live ingest. No session is deleted at the source yet, so `reingest --deleted` has nothing to do today.
- Full results come back in 0.05 to 0.3 s with the byte count recorded at ingest. The largest result is 120 KB.
- With `MEM_PATTERNS_TOOLS=true` (now on), 7 traps clear the score floor. None of them enters the global top 5 of the digest.

### Phase 4 results (2026-10-25)

- Full re-ingest of all three tools with the daemon stopped: Cursor 470 sessions in 332 s, Copilot CLI 96 in 64 s, VS Code 57 in 22 s. That is 418 s of ingest and 444 s until all 624 sessions were enriched again (deterministic). Within REQ-006.
- The database had grown to 1,209 MB against 399 MB before this plan. The BM25 indexes held it: `tool_call_bm25` was 451 MB and 30 MB after `REINDEX`, `prompt_bm25` 133 MB and 8 MB, `document_content_bm25` 109 MB and 12 MB. pg_textsearch keeps deleted and updated rows until a rebuild, and the daemon re-ingests an active session every minute, which added several MB per minute.
- Fix: `toolCalls.replace` deletes only calls that are gone and updates only rows that changed. Over three minutes of active re-ingest the index then grew 8 KB. The daemon also rebuilds every BM25 index once a day with `REINDEX INDEX CONCURRENTLY`, which does not block writes (about 45 s in total, `memorcy optimize` by hand).
- After the rebuild the database is 448 MB, 49 MB above the starting point. Within REQ-006.

## 5. Alternatives

- **ALT-001**: Store full results in Postgres (about 140 MB for Cursor today). Simpler and needs no archive at read time, but a few file-read results of 1 MB each dominate, and the archive already keeps them. Kept as a config option (`MEM_RICH_RESULT_BYTES=0` meaning no cap).
- **ALT-002**: Use only the latest tree root per chat. Much simpler, but drops everything before the last summary, which is most of a long session.
- **ALT-003**: Read Cursor's `state.vscdb` (`composerData`, `bubbleId`) for IDE chats as well. Deferred: the agent databases cover current Cursor versions; the IDE store is a fallback for older chats and can be a later adapter.

## 6. Open questions

- **Q1**: Result cap: 8 KB keeps 90% of results whole for about 120 MB. Store everything instead (ALT-001), or cap lower?
- **Q2** (answered 2026-10-25): tool calls feed inference behind `MEM_PATTERNS_TOOLS`, now on. Trap scores weigh the failure rate as well as the count, so traps mostly land in project sections.
- **Q3**: Reasoning parts are mostly empty with a signature; when they do hold text, ingest it as a separate role or skip it?

## 7. Risks

- **RISK-001**: Cursor changes the database or tree format. Mitigation: fixtures and a parser that fails loudly; the archive keeps originals for re-parsing after a fix.
- **RISK-002**: Secrets leak into Postgres and the web UI, which listens on the LAN. Mitigation: scrubbing before storage, tests with real-looking tokens, and the raw view limited to localhost.
- **RISK-003**: Duplicate prompts when transcript and database disagree on text formatting. Mitigation: normalized-text deduplication and a re-ingest test on a real session pair.
- **RISK-004**: Large VS Code session files (53 MB) are rewritten on every message. Mitigation: re-parse only on mtime change, outside the sync queue if it takes more than a second.
