# Review of the My Backlog plan

The table split is the right shape. Status and claim live on `backlog_item`, and sessions, decisions, and documents stay the memory of what was said. Four gaps will make the phase checks fail or leave the page empty. Fix those before building.

Reviewed against the code on 2026-10-17. The plan is `plan/feature-backlog-view-v1.md`.

## What already holds

`enrichSession` in `src/enrichment/run.ts` and `writeDocument` in `src/ingest/notes.ts` are the two places that create todos. Re-enrichment deletes decision rows in `clearSessionContent` and writes them again, so a status column on `decision` would not survive. That is why ALT-003 is the wrong place to store a claim.

`canonicalRepo` in `web/src/lib/repos.ts` does what TASK-002 asks. `home-me-acme-db` becomes `acme-db`. `home-me-ai-acme-db` becomes `acme-db` because `ai` is in the location list. Copy the location list and `KNOWN_REPOS` with the function. The function body alone returns `ai-acme-db` for the second example.

The claim update is conditional on `status = "open"`. That matches how two callers should be kept off the same row. Leaving `GET /api/decisions` and `DecisionsView` alone matches REQ-013.

## Fix before implementation

### 1. Session todos have no backlog kind

TASK-010 copies each decision whose `kind` is `"todo"`. It never says which backlog `kind` to store. `extractDecisions` in `src/enrichment/deterministic.ts` stores the string `todo`. REQ-004 does not include `todo`. The page sections in REQ-008 are Tasks, Ideas, Proposals, RFCs, Plans, Specs, and Activities.

A row stored as `todo` has no section, so it never shows up. Set `kind` to `task` for those rows, same as an open checkbox in TASK-011.

### 2. `backlog claim --project` does not match the stored topic

Phase 4 says this command returns one open row:

```bash
./run.sh cli backlog claim --agent worker --project home-me-acme-db
```

The row's `topic` is `acme-db`, from `canonicalRepo`. TASK-007 filters on `topic`. The CLI flag is `--project`, and nothing says to run `canonicalRepo` on it before the query. A filter on the raw slug matches no row.

Do the same translation in `backlogData` (TASK-012 already says this) and when the accordion decides it is the filtered repo (TASK-016). The header `<select>` in `web/src/App.tsx` stores the raw slug, such as `home-me-acme-db`. The visible group label is `acme-db`. String equality leaves the matching group collapsed.

### 3. The default filter is two statuses, and the API takes one

REQ-009 defaults to Open plus In progress. TASK-012 takes `status` as one string and keeps only that status. The page cannot ask for the default with one query unless it downloads every row and filters locally.

Accept a list, for example `open,in_progress`, and use that when the chip is the default.

### 4. Existing notes and sessions never fill the table

The upsert runs inside `enrichSession` and `writeDocument`. `syncDocuments` skips a file whose mtime has not changed. Old sessions are not enriched again until the transcript changes.

After this ships, My Backlog stays empty until something is re-read. The phase 4 check that the page lists `acme-db` has no data to list. Add a one-shot pass over existing `decision` rows of kind `todo` and over notes that already went through inference.

### 5. Repo plans and RFCs are never classified

RISK-002 says the home-wide file corpus can match many paths. TASK-011 skips the upsert when `flags.infer` is false. `syncFiles` always calls `writeDocument` with `infer: false`, and the file walk returns before the checkbox loop. The notes vault (`~/Notes` by default) is the only corpus that infers.

`plan/feature-backlog-view-v1.md` is a file under the memorcy repo. The classifier test will call it a `plan`. Ingest will not write that row. Either classify the file corpus with the path skips from TASK-003, or change RISK-002 so it describes the notes vault only.

### 6. Starting work through the status route skips the claim lock

REQ-010 says two callers must not receive the same row, and the claim update is conditional on `status = "open"`. REQ-011 also allows `open` to `in_progress` through `setBacklogStatus`. That function loads the row, checks the move, then updates. It has no `WHERE status = "open"`.

Two callers can both read `open` and both write `in_progress`. Drop `open` to `in_progress` from the status route and require claim for that move.

## Confirm these behaviors

### A checked box stays an open backlog row

TASK-011 copies `parsed.tasks.open` only. `extractTasks` in `src/adapters/note-parse.ts` puts `- [x]` lines in `done`. On the next note sync the fingerprint is absent, `markSourceMissing` sets `source_present` false, and `status` stays `open` or `in_progress`.

The row remains on the default Open view, with the dim marker from TASK-016. Checking `- [x] validate perf` in the note does not mark the backlog row done. Say that in the plan if it is intentional.

### A deleted note never goes dim

CON-002 sets `source_present` false on the next sync of that source. `syncDocuments` only calls `writeDocument` for files that are still on disk and whose mtime changed. `prune` in `src/ops/maintenance.ts` deletes the `document` row and does not touch `backlog_item`.

A removed note keeps a normal open row. The dim marker never appears. Run `markSourceMissing` from `prune`, or from a pass over sources that were not seen this sync.

### RISK-001 names the wrong id

TASK-010 sets `source_id` to the session record id (`rid`). `clearSessionContent` deletes the decision rows and the `decided` edges. It keeps the session record. That id comes from `sessionRid(tool, external_id)` and does not change when the transcript is re-read.

The decision row id is what changes. The fingerprint is what keeps the backlog row, as the risk says. The sentence "source_id may change" fights TASK-010. An implementer who "fixes" that by storing the decision id will break `markSourceMissing` on the next enrich.

## Smaller notes

The phase 3 rule (a second ingest must leave `in_progress` in place and refresh `text`) is the reason the table exists. TEST-001 does not include it. Add that case next to the claim test. The manual TEST-002 claims do not pass `--project`. On a bank that already has open rows, the second claim returns a different row, so "prints no item" fails for a reason the test does not describe. Scope both claims to the project, and pass `--id` and `--agent` to `backlog status`.

`extractDecisions` turns a whole sentence into a todo, up to eight per session. "Next step is to check the logs." becomes a claimable task. The plan does not list that noise. Expect the Tasks section to fill with chat sentences, not only checkboxes.

`canonicalRepo` has to be copied with its two constants. RISK-003 is real. The test locks `acme-db` and the `ai-` prefix. It does not lock `ai-toolbox`, which is in `KNOWN_REPOS` so it is not split by the location rule.

TASK-005 does not write `kind` on update. A note that moves from `plan/` to a title that classifies as `spec` keeps kind `plan`, because the fingerprint is `doc:` plus the path. Include `kind` in the update set for document rows.

TASK-016 lists Claim, Done, Drop, and Reopen on every row. Done and Drop from `open` are rejected by REQ-011. Show each button only for a legal move.

TASK-012 and TASK-015 never give the JSON shape. Use one object the page can render without a second grouping pass, for example topics, then sections, then rows.

The goal says an agent claims an item. The interface agents already have is the MCP server in `src/mcp/server.ts`, and that server is read-only. This plan's claim path is the CLI and the local HTTP routes. A Cursor agent can run the CLI. It cannot claim through `memory_search`. Add MCP tools only if that is the path you want agents to use.

Upsert by a deterministic record id, the way `documentRid` and `sessionRid` already do. A `WHERE fingerprint = …` upsert is new in this codebase. A fixed id makes the "do not touch status on update" path the same pattern as `UPSERT session:… SET status = status OR 'raw'`.

## What I would change in the plan

1. TASK-010 stores `kind: "task"`.
2. CLI claim, list, and the accordion all compare `canonicalRepo(project)` to `topic`.
3. `GET /api/backlog` accepts the default pair `open` and `in_progress`.
4. `setBacklogStatus` rejects `open` to `in_progress`.
5. Add a backfill task, and point classification at the corpus you actually want (notes only, or files too).
6. Add one automated test that upserts an `in_progress` row a second time and asserts the status stayed.
