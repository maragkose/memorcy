---
goal: Add a My Backlog store that agents can claim and update, grouped by repo in the UI
date_created: 2026-10-17
status: 'Completed'
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-brightgreen)

Add a **My Backlog** tab and a separate `backlog_item` table. The table is the tracking record. Sessions, decisions, and documents stay the memory of what was said and written. The backlog is the list of work, including items an agent creates that never came from a note.

Extraction still feeds the table. A session sentence stored as `decision.kind = "todo"` is copied as backlog kind `task`. A matching RFC, plan, spec, proposal, or idea file is copied from both the notes vault and the home-wide file index. A later ingest refreshes the text and the kind, and leaves `status` alone. An agent claims one open row through the CLI. The page groups rows by repo topic. `home-me-acme-db` shows as `acme-db`.

The 2026-10-17 review in `plan/feature-backlog-view-v1-review.md` is applied below. Claim is the only way into `in_progress`. A one-shot backfill fills the table from rows that already exist. `src/mcp/server.ts` stays read-only. A Cursor agent claims work with `./run.sh cli backlog claim`.

## 1. Requirements & Constraints

- **REQ-001**: The header nav in `web/src/App.tsx` gains `{ id: "backlog", label: "My Backlog" }` immediately after Decisions.
- **REQ-002**: Rows live in `backlog_item`, defined in `src/core/schema.ts`. The page, the CLI, and the HTTP routes read and write only that table.
- **REQ-003**: Each row has `topic`, `kind`, `text`, `status`, `fingerprint`, `project`, `source_table`, `source_id`, `source_present`, `claimed_by`, `claimed_at`, `updated_by`, `created_at`, `updated_at`.
- **REQ-004**: `kind` is one of `task`, `idea`, `proposal`, `rfc`, `plan`, `spec`, `activity`. `activity` is for work that has no extracted source. A `decision` row whose `kind` is `"todo"` is stored here as `task`. The string `todo` is never a backlog kind.
- **REQ-005**: `status` is one of `open`, `in_progress`, `done`, `dropped`. A new extracted row starts `open`. A re-ingest must not change `status`, `claimed_by`, or `claimed_at`.
- **REQ-006**: The record id is `backlogRid(fingerprint)`, the same pattern as `documentRid` in `src/core/graph.ts`. For a document, `fingerprint` is `doc:` plus the file path. For a task or an agent-written row it is `text:` plus topic, kind, and the lowercased text with collapsed whitespace. Upsert that id. Do not look the row up with `WHERE fingerprint = …`.
- **REQ-007**: Every project filter is passed through `canonicalRepo` before it is compared to `topic`. That covers `backlogData`, `claimBacklogItem`, the CLI `--project` flag, and the accordion in `BacklogView`. The header `<select>` in `web/src/App.tsx` still stores the raw slug `home-me-acme-db`. The group label is `acme-db`. Expand the group when `canonicalRepo(project) === topic`.
- **REQ-008**: Inside a topic, sections are Tasks, Ideas, Proposals, RFCs, Plans, Specs, Activities, in that order. A section with zero rows after the status filter is omitted.
- **REQ-009**: The page has status chips: Open, In progress, Done, Dropped, All. The default chip is Open work, which asks for both `open` and `in_progress`. `GET /api/backlog` takes `status` as a comma-separated list. Omit the parameter and the server uses `open,in_progress`. `All` sends `open,in_progress,done,dropped`.
- **REQ-010**: Claim picks one `open` row, sets `status` to `in_progress`, and sets `claimed_by` and `claimed_at`. The update is conditional on `status = "open"`. If the row was already taken, the caller tries the next open row, at most five times, then returns no item. `setBacklogStatus` rejects `open` to `in_progress`.
- **REQ-011**: Status changes accept only these moves: `in_progress` to `done`, `dropped`, or `open`; `done` to `open`; `dropped` to `open`. Any other move, including `open` to `in_progress`, `done`, or `dropped`, is rejected.
- **REQ-012**: Releasing a row (`in_progress` to `open`) clears `claimed_by` and `claimed_at`.
- **REQ-013**: `GET /api/decisions` and `DecisionsView` stay unchanged. Gotchas and decisions are not copied into the backlog.
- **REQ-014**: `GET /api/backlog` returns `{ topics: [{ topic, counts, sections: [{ kind, items }] }] }`. Each item has `id`, `text`, `kind`, `status`, `project`, `source_table`, `source_id`, `source_present`, `claimed_by`, `updated_at`. The page renders that tree and does not group again.
- **CON-001**: Do not add a model call. Document kinds come from `classifyBacklogDoc`. Tasks come from existing `decision.kind = "todo"` rows and from open markdown checkboxes.
- **CON-002**: Do not delete a `backlog_item` when the source disappears. Set `source_present` to false. Agent-created rows have empty `source_table` and are never marked missing.
- **CON-003**: Copy `canonicalRepo` together with `LOCATION` and `KNOWN_REPOS` into `src/core/repos.ts`. The function body without those two constants returns `ai-acme-db` for `home-me-ai-acme-db`. Do not edit `web/src/lib/repos.ts`.
- **CON-004**: Do not add claim or status tools to `src/mcp/server.ts`. That server stays read-only. Agents that already call `memory_search` keep doing that. Agents that should pick work run the CLI.
- **SEC-001**: Claim and status routes are local, like the rest of `src/serve/server.ts`. `agent` is a caller-supplied name stored on the row, not an authenticated user.

## 2. Implementation Steps

### Phase 1 — Table, topic label, and classifier

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | In the `DDL` string in `src/core/schema.ts`, after the `decision` table, add `DEFINE TABLE IF NOT EXISTS backlog_item SCHEMALESS` and fields from REQ-003. `status` defaults to `"open"`. `source_present` defaults to true. | ✅ | 2026-10-17 |
| TASK-002 | Create `src/core/repos.ts`. Copy `canonicalRepo`, `LOCATION`, and `KNOWN_REPOS` from `web/src/lib/repos.ts`. `canonicalRepo("home-me-acme-db")` returns `"acme-db"`. `canonicalRepo("home-me-ai-acme-db")` returns `"acme-db"`. `canonicalRepo("home-me-ai-ai-toolbox")` returns `"ai-toolbox"`. `canonicalRepo()` returns `"unscoped"`. | ✅ | 2026-10-17 |
| TASK-003 | Create `src/core/backlog.ts`. Export `BacklogKind`, `BacklogStatus`, `backlogRid(fingerprint)`, `fingerprintFor(input)`, and `classifyBacklogDoc({ path, title })`. `backlogRid` returns `` backlog_item:`${fingerprint}` `` using the same backtick form as `documentRid`. Classifier rules, first match on the lowercased title plus path: `rfc` if `/(^|[\\/_\s-])rfc([\s._-]|$)/` or `/rfc\d{3,}/`; `proposal` if `/\bproposal\b/`; `plan` if `/(^|[\\/])plan([\\/]|$)/` or `/\bimplementation plan\b/`; `spec` if `/\bspec\b/` or `/\bspecification\b/`; `idea` if `/\bideas?\b/`. Return null otherwise. Skip paths containing `node_modules`, `/.git/`, or `/dist/`. | ✅ | 2026-10-17 |
| TASK-004 | In `test/memory.test.mjs`, import `canonicalRepo` and `classifyBacklogDoc`. Assert the four topic examples in TASK-002, including `ai-toolbox`. Assert `docs/RFC-12.md` is `rfc`, `plan/feature-backlog-view-v1.md` is `plan`, `My proposal.md` is `proposal`, `spec.md` is `spec`, `ideas.md` is `idea`, and `README.md` is null. Assert `fingerprintFor` is stable for the same text and different when the topic or kind differs. | ✅ | 2026-10-17 |

Phase 1 is complete when `node --test test/memory.test.mjs` passes these assertions.

### Phase 2 — Upsert, claim, and status

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-005 | In `src/core/backlog.ts`, export `upsertBacklogItem(db, item)`. `item` carries `kind`, `text`, `project`, `source_table`, `source_id`. Compute `topic` with `canonicalRepo(project)` and `fingerprint` with `fingerprintFor`. `UPSERT` the id from `backlogRid(fingerprint)` and `SET text`, `kind`, `topic`, `project`, `fingerprint`, `source_table`, `source_id`, `source_present = true`, `updated_at = time::now()`, `created_at = created_at OR time::now()`, `status = status OR "open"`. Writing `kind` on update lets a file move from `plan` to `spec` while keeping the `doc:` id. Do not assign `claimed_by` or `claimed_at`. | ✅ | 2026-10-17 |
| TASK-006 | Export `markSourceMissing(db, sourceTable, sourceId, seenFingerprints)`. For rows with that `source_table` and `source_id` whose fingerprint is not in `seenFingerprints`, set `source_present` to false. Do not change `status`. An empty `seenFingerprints` list marks every row for that source missing. | ✅ | 2026-10-17 |
| TASK-007 | Export `claimBacklogItem(db, opts: { agent: string; topic?: string; kind?: BacklogKind })`. `agent` must be a non-empty string of at most 80 characters. If `opts.topic` is set, it is already a canonical topic. Callers that have a raw slug pass `canonicalRepo(slug)` at the CLI and HTTP boundary, not inside this function a second time. Select up to five `open` rows for the optional topic and kind, oldest `created_at` first. For each, `UPDATE` that id `SET status = "in_progress", claimed_by = $agent, claimed_at = time::now(), updated_by = $agent, updated_at = time::now() WHERE status = "open"`. Return the first row that comes back. Return null when none come back. | ✅ | 2026-10-17 |
| TASK-008 | Export `setBacklogStatus(db, opts: { id: string; status: BacklogStatus; agent: string })`. Load the row. Reject a move that is not in REQ-011, including `open` to `in_progress`. Apply the update with `WHERE status = $current` so a stale writer does not overwrite a claim. When the new status is `open`, clear `claimed_by` and `claimed_at`. Always set `updated_by` and `updated_at`. | ✅ | 2026-10-17 |
| TASK-009 | Export `createBacklogItem(db, opts: { text: string; kind: BacklogKind; project?: string; agent: string })`. `kind` may be `activity`. Reject empty text. Call `upsertBacklogItem` with empty `source_table`. | ✅ | 2026-10-17 |

Phase 2 is complete when a unit test upserts a row, sets it to `in_progress` by claim, upserts the same fingerprint again with new text, and asserts `status` is still `in_progress` and `text` is the new value. A second claim of that topic returns null.

### Phase 3 — Feed the table from extraction, including rows already stored

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-010 | In `enrichSession` in `src/enrichment/run.ts`, after the `addDecision` loop, call `upsertBacklogItem` for each decision whose `kind` is `"todo"`, with backlog `kind` `"task"`. `project` is `input.project`. `source_table` is `"session"`. `source_id` is the session `rid` from `sessionRid`. That id does not change when `clearSessionContent` deletes the decision rows. Then `markSourceMissing` for that session and the fingerprints just written. Ignore decisions and gotchas. Do not store the decision record id. | ✅ | 2026-10-17 |
| TASK-011 | In `writeDocument` in `src/ingest/notes.ts`, when `flags.infer` is true, upsert one backlog row per open checkbox (`kind` `"task"`, `source_table` `"document"`, `source_id` the path). For every corpus, including `infer: false` from `syncFiles`, if `classifyBacklogDoc` returns a kind, upsert one row with that kind, the document title as `text`, and fingerprint `doc:` plus path. Then `markSourceMissing` for that path and the fingerprints written in this call. A checked `- [x]` line is absent from `parsed.tasks.open`, so its fingerprint is not in the seen set and the row becomes `source_present = false`. Leave `status` as it is. Checking the box does not set the backlog row to `done`. | ✅ | 2026-10-17 |
| TASK-018 | Export `backfillBacklog(db)` from `src/core/backlog.ts` and call it from a CLI command `backlog backfill` in `src/cli/index.ts`. Select `decision` rows of kind `todo` through `decided`, and upsert each as `task` with `source_id` set to the session or document record id on the edge. Select `document` rows and upsert those `classifyBacklogDoc` accepts. This is the pass that fills My Backlog before the next transcript edit or mtime change. `syncDocuments` skips unchanged notes, and old sessions are not enriched again until the transcript changes. | ✅ | 2026-10-17 |
| TASK-019 | In `prune` in `src/ops/maintenance.ts`, after deleting a missing document path, call `markSourceMissing(db, "document", path, [])` for that path. `syncDocuments` never opens a file that is already gone, so this is the pass that dims a deleted note. | ✅ | 2026-10-17 |

Phase 3 is complete when `backlog backfill` creates at least one `task` from an existing todo, a second upsert of an `in_progress` row keeps that status, and `prune` dims a backlog row whose file is gone.

### Phase 4 — HTTP, CLI, and the page

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-012 | In `src/serve/data.ts`, add `backlogData(db, opts: { project?: string; statuses?: BacklogStatus[] })`. Read `backlog_item`. If `project` is set, keep rows whose `topic` equals `canonicalRepo(project)`. If `statuses` is omitted, use `open` and `in_progress`. Group into the REQ-014 shape and the REQ-008 section order. Sort topics by count of `kind = "task"` and `status = "open"`, then by name. `unscoped` is last. | ✅ | 2026-10-17 |
| TASK-013 | In `src/serve/server.ts`, add `GET /api/backlog`, `POST /api/backlog` (create), `POST /api/backlog/claim`, and `POST /api/backlog/status`. `status` query is the comma list from REQ-009. Claim body is `{ agent, project?, kind? }`. The handler sets `topic` to `canonicalRepo(project)` when `project` is present, then calls `claimBacklogItem`. Status body is `{ id, status, agent }`. Create body is `{ text, kind, project?, agent }`. Return 400 when `agent` is empty or the status move is rejected. Return `{ item: null }` when claim finds nothing. | ✅ | 2026-10-17 |
| TASK-014 | In `src/cli/index.ts`, add `backlog` (prints the REQ-014 tree), `backlog backfill`, `backlog claim --agent <name> [--project <slug>] [--kind <kind>]`, `backlog status --id <id> --status <status> --agent <name>`, and `backlog add --text <text> --kind <kind> --agent <name> [--project <slug>]`. `claim` and `backlog` pass `canonicalRepo` of `--project` before filtering. Document the commands in the help text. | ✅ | 2026-10-17 |
| TASK-015 | In `web/src/api.ts`, add types matching REQ-014 and `api.backlog(project?, statuses?)`, `api.claimBacklog`, `api.setBacklogStatus`, `api.addBacklogItem`. The default `api.backlog` call omits `status` so the server applies `open,in_progress`. | ✅ | 2026-10-17 |
| TASK-016 | Create `web/src/components/BacklogView.tsx`. Props: `project`, `onSelectSession`, `onOpenDocument`. Status chips from REQ-009. Render `topics[].sections[].items` as returned. Each topic starts collapsed. Expand it when `canonicalRepo(project) === topic`. A row shows text, status, `claimed_by` when set, and a dim marker when `source_present` is false. Show Claim only when `status` is `open`. Show Done and Drop only when `status` is `in_progress`. Show Reopen when `status` is `in_progress`, `done`, or `dropped`. Claim sends agent name `ui`. A session source opens `onSelectSession` with the session id parsed from `source_id`. A document source opens `onOpenDocument` with the path. An activity has no source link. Include a short add form: text, kind, submit, using the header project slug. | ✅ | 2026-10-17 |
| TASK-017 | In `web/src/App.tsx`, add the `backlog` view and render `BacklogView`. Document open must set `selectedDoc` and must leave the visible tab on My Backlog. `DocumentPanel` already opens from `selectedDoc`. | ✅ | 2026-10-17 |

Phase 4 is complete when, after `backlog backfill`, the UI lists a topic such as `acme-db`, `./run.sh cli backlog claim --agent worker --project home-me-acme-db` returns one open row in that topic, and a second claim with the same `--project` does not return that row.


Shipped notes (recorded 2026-10-26):

- Built in `046f40c` (2026-10-17) after the review in `feature-backlog-view-v1-review.md`. `51cb096` (2026-10-21) keyed rows by repo, so a moved clone keeps its project and claims, and added active work from recent sessions.
- The tasks name SurrealDB code (`DDL` in `src/core/schema.ts`, `UPSERT`). The storage refactor moved the table to Postgres (`backlog_item` in `src/store/pg/migrations/003_tables.sql`). The functions in `src/core/backlog.ts` and the API, CLI, and page kept their names.

## 3. Alternatives

- **ALT-001 / Separate table (this plan)**: `backlog_item` owns status and claim. Extraction copies titles in. Agents and the page update the copy. The memory graph is unchanged when work moves to done.
- **ALT-002 / Read-only view**: Group `decision` and `document` rows in the page and do not store status. Rejected. An agent cannot claim a row, and a second ingest would have nowhere to keep progress.
- **ALT-003 / Status columns on `decision` and `document`**: Store `status` on the source rows. Rejected. `clearSessionContent` deletes decision rows on re-enrichment and writes them again, so a status column there would not survive.

## 4. Dependencies

- **DEP-001**: Todo text already produced by `extractDecisions` in `src/enrichment/deterministic.ts` and by `extractTasks` in `src/adapters/note-parse.ts`. `extractDecisions` emits up to eight sentences per session. Those sentences become claimable tasks. Checkbox tasks from notes are the tighter source.
- **DEP-002**: `enrichSession` in `src/enrichment/run.ts`, `writeDocument` in `src/ingest/notes.ts`, and `prune` in `src/ops/maintenance.ts` are the write paths that must call the backlog helpers. `syncFiles` reaches `writeDocument` with `infer: false` and still gets document classification from TASK-011.
- **DEP-003**: `applySchema` runs the `DDL` string on startup, so the new table appears on the next server start.
- **DEP-004**: `src/mcp/server.ts` is read-only. This plan does not change it.

## 5. Files

- **FILE-001**: `src/core/schema.ts` — `backlog_item` table.
- **FILE-002**: `src/core/repos.ts` — new. `canonicalRepo`, `LOCATION`, `KNOWN_REPOS`.
- **FILE-003**: `src/core/backlog.ts` — new. Classifier, `backlogRid`, upsert, claim, status, create, backfill.
- **FILE-004**: `src/enrichment/run.ts` — copy session todos as kind `task`.
- **FILE-005**: `src/ingest/notes.ts` — checkbox tasks when inferring, and `classifyBacklogDoc` for notes and files.
- **FILE-006**: `src/ops/maintenance.ts` — `prune` dims backlog rows for deleted paths.
- **FILE-007**: `src/serve/data.ts` — `backlogData` in the REQ-014 shape.
- **FILE-008**: `src/serve/server.ts` — list, create, claim, and status routes.
- **FILE-009**: `src/cli/index.ts` — `backlog` commands, including `backfill`.
- **FILE-010**: `web/src/api.ts`, `web/src/components/BacklogView.tsx`, `web/src/App.tsx`.
- **FILE-011**: `test/memory.test.mjs` — topic, classifier, fingerprint, claim, and second-upsert tests.
- **FILE-012**: `web/src/lib/repos.ts` and `src/mcp/server.ts` — read only. Do not edit.

## 6. Testing

- **TEST-001**: `node --test test/memory.test.mjs` covers the classifier, `acme-db`, `ai-acme-db`, and `ai-toolbox`, fingerprint stability, a claim of one open row, and a second upsert that keeps `in_progress` while replacing `text`.
- **TEST-002**: `./run.sh cli backlog add --text "try claim" --kind activity --agent spec --project home-me-acme-db`, then `backlog claim --agent a --project home-me-acme-db` and `backlog claim --agent b --project home-me-acme-db`. The first prints the item. The second prints no item for that topic. `backlog status --id <id> --status done --agent a` moves it to done.
- **TEST-003**: Run `backlog backfill`, open My Backlog, expand the topic whose label is `canonicalRepo` of the header slug, claim one row, mark it done, and confirm Decisions is unchanged.

## 7. Risks & Assumptions

- **RISK-001**: A session re-enrich deletes decision rows and writes them again. The session record id in `source_id` stays the same, because `sessionRid(tool, external_id)` does not change. The decision record id does change. Store the session id. The `text:` fingerprint is what keeps the backlog row and its status. An implementer who stores the decision id will make `markSourceMissing` miss the row on the next enrich.
- **RISK-002**: `syncFiles` indexes the home directory. `classifyBacklogDoc` runs on that corpus, so a path named `plan/` or `RFC-12.md` becomes a row. The `node_modules`, `.git`, and `dist` skips, plus one `doc:` fingerprint per path, bound the copies. A markdown file that only mentions the word "plan" in the body does not match.
- **RISK-003**: `src/core/repos.ts` and `web/src/lib/repos.ts` can drift. The test locks `acme-db`, the `ai-` location prefix, and `ai-toolbox`.
- **RISK-004**: `extractDecisions` promotes a whole sentence, for example "Next step is to check the logs.", into a claimable task, up to eight per session. The Tasks section will contain chat sentences as well as checkbox lines. This version does not add a second filter.
- **ASSUMPTION-001**: Topic means `canonicalRepo` of the project slug. It is not a free-form tag.
- **ASSUMPTION-002**: The UI agent name is the literal `ui`. CLI and other agents pass their own `--agent` name.
- **ASSUMPTION-003**: Claim is the only move from `open` to `in_progress`. The page does not auto-assign work, and Done is not offered on an open row.
- **ASSUMPTION-004**: A checked `- [x]` box and a deleted file dim the row (`source_present` false) and do not set `status` to `done`. Done is an explicit status update. A deleted file goes dim when `prune` runs, not when the notes walker skips it.
