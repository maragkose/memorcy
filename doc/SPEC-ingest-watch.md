# Spec — Watch-driven ingest (no full-corpus poll)

- **Status:** Draft for review
- **Author:** memorcy
- **Depends on:** current daemon poll loop (`src/daemon/index.ts`)
- **Related:** [`ARCHITECTURE.md`](./ARCHITECTURE.md) §5–§7

## Summary

The daemon already *writes* incrementally: a session, note, or commit is upserted
only when its mtime or hash is new. Discovery is not incremental. Every
`MEM_INGEST_INTERVAL_MS` (default 60 s) the process re-walks every notes root,
re-stats every Cursor transcript, and re-runs `git log` on every discovered repo.

On this machine that meant walking `$HOME` (~27k directories, ~143k files) plus
`git log --since=180days` on ~49 repos, every minute, to apply a handful of
updates. The daemon sat at tens of percent of a core in bursts. SurrealDB itself
was mostly idle.

This spec replaces that poll with five changes that ship together as one ingest
redesign:

1. **Watch, don't walk** — inotify on transcript trees, note roots, and each
   repo's `HEAD`. A slow poll stays as a safety net.
2. **Append sessions** — a grown JSONL file adds only new lines. Stop deleting
   and rewriting the whole session on every mtime bump.
3. **Batch writes** — one Surreal transaction per session (or a chunk of events),
   not one query per prompt.
4. **Git: compare HEAD first** — run `git log` only when `HEAD` moved, and only
   for the new range.
5. **Split timers** — sessions stay near-real-time. Notes, git, and pattern
   recompute get their own slower clocks, and patterns skip a pass when nothing
   new arrived.

The walk is now two corpora, not one:

- **Notes** (`MEM_NOTES_ROOTS`, default `~/Notes`) stay on the session poll.
  These are small vaults. Add `~/Documents` (or any other dir) with `:`.
- **Files** (`MEM_FILES_ROOTS`, default `$HOME`) is the old whole-home notes
  walk. It runs on its own 20 min timer and does not infer Layer-1 structure.
  Note vaults are skipped so the same file is not ingested twice.

Watchers, append, batching, and git HEAD checks are still future work.
The current daemon serializes ingestion (including due file scans), pattern
recompute, and digest export in a coalescing maintenance queue to reduce peak
memory. The file scan retains its own cadence but may now delay session polling.
RocksDB memory defaults are documented in the README's **Memory use** section.

## Goals and non-goals

**Goals**

- Idle daemon CPU near zero when no files are changing.
- An active Cursor chat is ingested within a couple of seconds of a transcript
  write, without re-reading the whole file.
- Git ingest costs one `rev-parse` per known repo per tick (or a watch on
  `.git/HEAD`), not a 180-day log dump.
- Pattern recompute runs only after new evidence, not on a blind hourly wipe
  that races ingest (`Transaction conflict: Resource busy` in current logs).
- Existing graph contents stay valid. No re-bootstrap required.

**Non-goals**

- No change to the graph *meaning* (same node/edge types). New fields are
  ingest bookkeeping only.
- No deep `~/.cursor/chats` SQLite backfill (still phase 5 in Architecture).
- No Surreal RocksDB cache tuning in this spec. RAM is a separate ops knob.
- No deletion of the ~6k `document` nodes already ingested from `$HOME`. Prune
  is a later, explicit command if you want that corpus gone.
- No new database engine and no extra broker. Watchers live in the daemon.
  Surreal LIVE queries stay the enrichment bus they already are.

## Where we are today

Grounded in the shipped code.

| Path | Today |
|---|---|
| Daemon loop | One `syncOnce()` on `cfg.ingest.intervalMs` (60 s). Overlapping ticks skip. |
| Sessions | `CursorAdapter.discover()` `readdir` + `stat` every transcript. `syncChanged` compares `source_mtime`. Hits call `writeSession`. |
| `writeSession` | `clearSessionContent` (delete prompts, `contains`, `touched`, `decided`, `ran`) then `adapter.read()` the whole JSONL, then `addPrompt` / `addCommand` / `touchFile` **once per event**. |
| `CursorAdapter.watch()` | No-op. Log line: "live capture not yet implemented (phase 2)". |
| Notes | `NotesSource.walk()` of `MEM_NOTES_ROOTS` (default `~/Notes`) on the session poll. Incremental write by mtime. |
| Files | Same walker on `MEM_FILES_ROOTS` (default `$HOME`), own 20 min timer, `corpus=file`, no Layer-1 infer. Skips note vaults. |
| Git | `discoverRepos()` under `$HOME` (depth 2), then `git log --since --max-count --name-only` per repo. Skip hashes already in `commit`. |
| Patterns | Hourly `loadEvidence` of every ready session with graph expansion, then `DELETE evidence; DELETE pattern;` and rewrite. |
| Digest | Own 5 min timer, plus a rewrite after any session update. |

Worked failure: an active chat. Logs show the same session updated as
`38 events`, then `41`, then `45` one minute apart. Each pass deleted the
previous prompts and inserted the full file again. Surreal is started with
`Sync mode: every transaction commit`, so each of those inserts fsyncs.

```mermaid
flowchart LR
  subgraph today["Today: poll the world, write a little"]
    T["60s timer"] --> W["walk $HOME / notes roots"]
    T --> S["stat every transcript"]
    T --> G["git log on every repo"]
    S --> C{"mtime new?"}
    C -->|yes| R["delete session content"]
    R --> I["insert every event, 1 query each"]
    C -->|no| X["skip write"]
    W --> C2{"mtime new?"}
    G --> C3{"hash unseen?"}
  end
```

## Proposed flow

```mermaid
flowchart LR
  subgraph proposed["Watch + append + batch"]
    FS["inotify: jsonl / notes / HEAD"] --> Q["debounce queue"]
    Q --> A["append new JSONL lines"]
    Q --> N["re-read one note"]
    Q --> GH["git log oldHEAD..HEAD"]
    A --> TX["one Surreal transaction"]
    N --> TX
    GH --> TX
    TX --> P["dirty flag"]
    P --> PAT["pattern recompute if dirty"]
    SN["slow poll 15-30 min"] -. safety net .-> Q
  end
```

---

## 1. Watch, don't walk

Replace the 60 s full discover as the *primary* trigger.

### What to watch

| Source | Watch target | Event that matters |
|---|---|---|
| Cursor sessions | `~/.cursor/projects/*/agent-transcripts/` (recursive) | `*.jsonl` write/rename/create |
| Notes | each `MEM_NOTES_ROOTS` entry (recursive) | allowlisted extension, same ignore/secret/size rules as today |
| Files | each `MEM_FILES_ROOTS` entry (recursive), minus note vaults | same extension/ignore/secret/size rules; no infer |
| Git | each known repo's `.git/HEAD` and `.git/refs/heads` | file change → treat as possible new commits |
| Claude (later) | same pattern under `~/.claude` once that adapter exists | out of scope until the adapter reads files |

Use Node `fs.watch` with `{ recursive: true }` (Linux inotify, Node 20+ which we
already run). No new dependency unless recursive watch proves flaky on a root;
then `chokidar` is the escape hatch, not the default.

### Behaviour

- Debounce per path, 300–500 ms, so a JSONL that is written several times in one
  reply collapses to one ingest.
- A watch event names the file. Ingest **that** session/note/repo. Do not
  rediscover siblings.
- Directory create (new Cursor project, new notes folder): start watching it.
  Directory delete: drop the watcher.
- `syncing` already serializes ticks. Keep that. Watch events enqueue; one
  worker drains the queue.
- Git repo *discovery* (finding new clones under `$HOME`) is not a watch. It
  stays on the slow safety-net poll, or on explicit `MEM_GIT_ROOTS`.

### Safety-net poll

Keep a full discover, but slow:

- Default **20 minutes**, env `MEM_INGEST_POLL_MS` (new).
- Purpose: files we missed (watch overflow, NFS, editor atomic-rename onto a
  path we were not watching yet).
- Same incremental write rules as today. A no-change poll must not write.

`MEM_INGEST_WATCH=false` disables watchers and uses only the slow poll (ops
escape hatch). Do not keep the current 60 s full walk as a supported mode.

### Files

- `src/daemon/index.ts` — watch setup, queue, stop on shutdown.
- `src/adapters/cursor.ts` — implement `watch()`, or replace it with a shared
  watcher helper the daemon owns.
- `src/adapters/notes.ts` — `watch(root)` or daemon-owned.
- `src/adapters/git.ts` — watch `HEAD` for repos returned by `discoverRepos()`.
- New `src/ingest/watch.ts` is fine if the helper would otherwise be copied
  three times.

### Done when

- Creating or appending a transcript under `agent-transcripts/` produces a
  session upsert without a full project `readdir`.
- Saving a note under `~/Notes` indexes that file only (Layer 1).
- Saving a markdown file under `$HOME` indexes it on the files timer (`corpus=file`).
- `git commit` in a watched repo triggers git ingest for **that** repo only.
- With no file activity, daemon CPU stays near idle between safety-net polls.

---

## 2. Append sessions

`writeSession` today is "delete the session's graph, re-read the file from byte
0." That is correct when a file is rewritten. It is the wrong default for
Cursor JSONL, which grows by appending lines.

### Bookkeeping on `session`

Add two optional fields (schema `DEFINE FIELD IF NOT EXISTS`):

| Field | Type | Meaning |
|---|---|---|
| `source_offset` | `int` | byte position already ingested (0 = none) |
| `source_bytes` | `int` | file size at last successful ingest |

Keep `source_mtime`. It remains the cheap "did anything happen?" check for the
safety-net poll.

### Read rules

Given a session file of size `n` and stored `(offset, bytes)`:

1. **New session** (`offset` missing): read from 0, then set `offset = n`.
2. **Grew** (`n > offset` and `n >= bytes`): open the file, `seek(offset)`,
   parse new JSONL lines, insert those events, set `offset = n`.
   Do **not** call `clearSessionContent`.
3. **Truncated or replaced** (`n < offset` or `n < bytes`): today's full
   rewrite (`clearSessionContent` + read from 0). Editors that rewrite the
   whole file take this path. JSONL append never should.
4. **Same size, newer mtime**: treat as replace (case 3). A same-length rewrite
   is rare; guessing append would duplicate or skip lines.

`CursorAdapter.read` needs an optional `{ startByte }` (or a new `readFrom`).
Do not parse lines before `startByte`. If `startByte` lands mid-line (crash
during write), skip the partial line and continue; the next full line is the
unit of ingest.

### Enrichment

Appending new prompts should refresh the summary, but must not duplicate
decisions from the old portion.

- Re-run `enrichSession` on the **concatenated** prompt list (cheap for the
  deterministic provider).
- Before writing decisions, delete only `decided` / `decision` for that
  session (already inside `clearSessionContent` today). Extract a
  `clearSessionDecisions` helper so append can refresh summary+decisions
  without touching prompts.

LIVE subscriber: `upsertSession` on an already-`ready` session must not flip
status back to `raw` (today: `status = status OR 'raw'`, which is correct).
Append path calls enrichment inline, same as `writeSession` with a provider.

### Files

- `src/core/schema.ts` — `source_offset`, `source_bytes` on `session`.
- `src/core/graph.ts` — persist those fields in `upsertSession`.
- `src/ingest/backfill.ts` — split `writeSession` into `writeSession` (full)
  and `appendSession` (cases 2). `syncChanged` picks the rule above.
- `src/adapters/cursor.ts` — byte-ranged `read`.
- `src/adapters/types.ts` — optional start offset on `read` if other adapters
  share the interface.

### Done when

- A session that grows from 40 to 41 JSONL lines inserts one event, not 41.
- `SELECT count()` on `prompt` for that session goes up by one, not down-and-up.
- Truncating a fixture file still converges (full rewrite, no duplicates).

---

## 3. Batch writes

Each `addPrompt` / `addCommand` / `touchFile` is its own `db.query`. With
Surreal's per-commit fsync, a 200-event session is 200+ fsyncs. Append (spec §2)
makes the common case small; a first ingest or a full rewrite is still large.

### Rule

One SurrealQL script per session write (or per chunk of at most 100 events if a
single query payload gets too big):

- `UPSERT session` + `RELATE about`
- For each new prompt: `CREATE prompt` + `RELATE contains`
- For each new command: `UPSERT command` + `RELATE ran`
- For each file ref: `UPSERT file` + `RELATE touched`

Use one `db.query` with parameters (`$events` array + `FOR $e IN $events`).
Do not open a separate websocket round-trip per event.

`clearSessionContent` stays one query (it already is).

Notes `writeDocument` is already one upsert plus a few relates. Leave it unless
profiling shows `relateMentions` (`string::ends_with` over `file`) as a hotspot
on large graphs. Out of scope unless we hit it.

### Files

- `src/core/graph.ts` — `addPrompt` / `addCommand` / `touchFile` gain a batch
  sibling, e.g. `addSessionEvents(db, rid, events[])`.
- `src/ingest/backfill.ts` — collect events from `adapter.read`, then one batch
  call. Keep the generators; do not stream each event to the DB.

### Done when

- A 100-event fixture ingest issues a handful of queries (session upsert, batch
  events, enrichment), not ~100.
- Graph contents match today's per-event path (same prompt texts, same `touched`
  files). A small fixture test is enough.

---

## 4. Git: compare HEAD first

`syncCommits` already skips known hashes. It still pays for a full
`git log --since=180days --name-only --max-count=500` on every repo, every tick,
to discover that skip.

### Bookkeeping on `repo`

The `repo` table exists (`root_path`, `remote`) but git ingest never upserts
it. Start using it:

| Field | Type | Meaning |
|---|---|---|
| `root_path` | string | absolute path (already in schema) |
| `slug` | string | same slug `addCommit` stores as `commit.repo` |
| `head` | string | last ingested `HEAD` SHA |
| `scanned_at` | datetime | last successful pass |

### Per-tick algorithm

For each known repo (from `MEM_GIT_ROOTS`, or the last discovery set):

1. `git rev-parse HEAD` (or read the watched `HEAD` file).
2. If SHA equals stored `head`, skip. No `git log`.
3. If SHA is new: `git log --name-only oldHEAD..HEAD` (first run: keep today's
   `--since` / `--max-count` window). Insert unseen hashes as today.
4. Store the new `head`.

Watch (spec §1) on `.git/HEAD` jumps straight to step 3 for that repo.

New clones still need discovery. That stays on the safety-net poll (or on
`MEM_GIT_ROOTS`). Do not `find $HOME -name .git` every 60 s.

### Files

- `src/core/schema.ts` — `head`, `slug`, `scanned_at` on `repo` if missing.
- `src/core/graph.ts` — `upsertRepo`, `existingRepoHeads()`.
- `src/ingest/git.ts` — HEAD short-circuit; ranged `git log`.
- `src/adapters/git.ts` — `revParse(repo)`, `readCommits(repo, { sinceSha })`.

### Done when

- Two daemon ticks with no new commits spawn ~1 `git rev-parse` per repo and
  zero `git log`.
- One new commit produces one `commit` node and updates `repo.head`.
- First run on a new repo still respects `MEM_GIT_LOOKBACK_DAYS` /
  `MEM_GIT_MAX_COMMITS`.

---

## 5. Split timers

One interval currently runs sessions + notes + git. Patterns and the digest
already have their own clocks, but patterns always recompute, and the digest
safety net rewrites the `.mdc` file even when memory did not change.

### Clocks

| Job | Default | Env | Trigger besides the timer |
|---|---|---|---|
| Session watch | event-driven | (watch on) | — |
| Session safety-net poll | 20 min | `MEM_INGEST_POLL_MS` | — |
| Notes safety-net poll | 20 min | `MEM_NOTES_POLL_MS` | note watch events |
| Git safety-net poll | 20 min | `MEM_GIT_POLL_MS` | HEAD watch events |
| Patterns | 1 h (keep) | `MEM_PATTERNS_INTERVAL_MS` | skip if not dirty |
| Digest | 5 min (keep) | `MEM_MDC_INTERVAL_MS` | skip if not dirty; still write after a real session ingest |

`MEM_INGEST_INTERVAL_MS=60000` is retired as "run everything." Keep the name as
an alias for `MEM_INGEST_POLL_MS` for one release if anything external sets it,
then drop the alias.

### Dirty flag

The daemon holds an in-memory `ingestGeneration` counter. Session/note/git
writes that actually changed a row bump it. Pattern recompute and digest
export record the generation they last consumed. If the number has not moved,
skip the work.

Hourly pattern skip avoids the `DELETE pattern` vs ingest transaction conflict
when the machine is idle. After a real ingest, the next pattern tick (or an
optional short delay, e.g. 2 min after the bump) still runs.

### Files

- `src/core/config.ts` — new interval fields and defaults.
- `src/daemon/index.ts` — three poll timers + dirty gate on patterns/mdc.
- `.env.example` / README table — document the new knobs. Do not add them to
  the host `.env` unless we change a default away from code.

### Done when

- An idle daemon over 20 minutes: no notes walk, no `git log`, no pattern
  `DELETE`, no digest rewrite except the first boot write.
- Saving a note does not scan Cursor transcripts.
- `git commit` does not walk `~/Notes`.

---

## Suggested ship order

Each phase is independently useful. Do not wait for watchers to land append.

1. **§5 split timers + dirty flag** — smallest diff, stops idle pattern/digest
   churn immediately. Files already on a 20 min timer; notes stay on the session poll.
2. **§4 git HEAD** — removes the 49-repo `git log` from every tick.
3. **§3 batch writes** — makes remaining full session ingest cheap.
4. **§2 append sessions** — makes the active-chat path cheap.
5. **§1 watchers + slow safety-net poll** — removes the walks.

§3 before §2 is optional; append without batching is still a win. Watchers last
because they need a queue and shutdown story, and because §4/§2 already cut
cost if a poll still fires.

## Config (after this spec)

| Variable | Default | Role |
|---|---|---|
| `MEM_NOTES_ROOTS` | `~/Notes` | Layer-1 vaults; add more with `:` |
| `MEM_FILES_ROOTS` | `$HOME` | home-wide search index |
| `MEM_FILES_INTERVAL_MS` | `1200000` | files walk cadence |
| `MEM_INGEST_WATCH` | `true` | inotify on; `false` = slow poll only |
| `MEM_INGEST_POLL_MS` | `1200000` | 20 min safety-net discover |
| `MEM_NOTES_POLL_MS` | `1200000` | notes safety-net (after watchers land) |
| `MEM_GIT_POLL_MS` | `1200000` | git discovery + HEAD check if watch missed |
| `MEM_INGEST_INTERVAL_MS` | (deprecated) | alias of `MEM_INGEST_POLL_MS` |

Host `.env` sets `MEM_NOTES_ROOTS=/home/me/Notes` and `MEM_FILES_ROOTS=/home/me`.

## Testing

- **TEST-001** — fixture JSONL: ingest, append one line, assert prompt count +1
  and `source_offset` equals file size.
- **TEST-002** — same fixture truncated then rewritten: no duplicate prompts.
- **TEST-003** — batch ingest of N events: query count bounded (spy on `db.query`
  or a test double), graph equal to a per-event gold run.
- **TEST-004** — fake repo: two `syncCommits` with unchanged HEAD → `git log`
  not invoked (inject a `GitSource` fake).
- **TEST-005** — daemon dirty flag: pattern/mdc functions not called when
  generation is unchanged (unit-test the gate, not the whole process).
- **TEST-006** — watch: write a temp jsonl under a temp projects dir, assert
  ingest ran for that session id only. Skip on platforms without recursive
  `fs.watch` if we ever run CI there; Linux is the target.

No need to stand up live Surreal for TEST-004/005. 001–003 can use the existing
DB helpers if tests already do; otherwise a mocked `Surreal` is enough for
query-shape tests.

## Risks

- **RISK-001** — inotify watch count. Many Cursor projects + a large notes tree
  can hit `fs.inotify.max_user_watches`. Mitigate: watch `agent-transcripts`
  per project, not the entire `~/.cursor`. Document the sysctl if it fires.
- **RISK-002** — atomic save (`file.tmp` + rename). Watch the directory, treat
  rename-to-`*.jsonl` / allowlisted ext as a change. Safety-net poll catches
  misses.
- **RISK-003** — append vs rewritten JSONL. The size/offset rules in §2 are the
  mitigation. If Cursor ever rewrites transcripts in place at the same length,
  we full-rebuild on mtime (case 4).
- **RISK-004** — `git log A..B` after a force-push. If `oldHEAD` is not an
  ancestor, fall back to today's `--since` window and skip hashes already
  stored (already idempotent).
- **ASSUMPTION-001** — Cursor agent transcripts are append-only JSONL. That is
  true on this machine today (`~/.cursor/projects/.../agent-transcripts/`).
- **ASSUMPTION-002** — Linux + Node 20+ (this host). Recursive `fs.watch` is
  acceptable.

## Alternatives not taken

- **ALT-001** — only raise `MEM_INGEST_INTERVAL_MS` to 5–10 min. Cheap, still
  walks the world, still full-rewrites an active chat. Stopgap, not the design.
- **ALT-002** — Cursor `stop` hook as the only live path. Reliable for "session
  ended," too late for mid-session recall. Watchers cover in-progress chats;
  a hook can remain an extra nudge later.
- **ALT-003** — Surreal import of raw files. Would bypass adapters and the
  common event schema. Rejected.
