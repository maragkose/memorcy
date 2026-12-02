# Spec — Pattern surfaces (scope, extractors, curation, evidence)

- **Status:** Draft for review
- **Author:** memorcy
- **Depends on:** [`SPEC-notes-and-pattern-inference.md`](./SPEC-notes-and-pattern-inference.md) (Layer 1+2, shipped)
- **Related:** [`ARCHITECTURE.md`](./ARCHITECTURE.md)

## Summary

Layer 2 already infers ways of working: languages from file extensions, time of day,
commit-message shape, and repeated decision text. Those facts are global, phrased as
statistics, and listed without a way to open the evidence or to kill a bad line.

This spec is four slices on that engine. They share one data-model change
(`scope` on a pattern, a separate prefs table) and then split:

1. **Project-scoped profiles and actionable labels** — digest and `session_resume`
   inject instructions for *this* repo, not a lifetime mix of Markdown and C++.
2. **Three new extractors** — commands, libraries, layout — still deterministic.
3. **Pin and mute** — you confirm or bury a pattern so it cannot ossify.
4. **Evidence click-through** — the Profile tab shows the sessions, commits, and
   decisions behind a support count.

Nothing here asks a model to invent preferences. Optional LLM narration stays
phrasing-only, as Layer 2 already said. Narration may rephrase `label`; it must
leave `action` deterministic, because `action` is an instruction that goes verbatim
into the always-applied rule file. A model rewording an instruction is a way to
drift its meaning.

## Goals and non-goals

**Goals**

- A cold-start briefing for a project includes how you work *in that project*.
- Digest lines read as standing instructions, with a score that says how hard they bind.
- Three more extractors using graph data we already store, or a small ingest gap we close.
- You can pin or mute a pattern without waiting for the next hourly recompute to
  "maybe" drop it.
- A support count in the Profile tab is clickable.

**Non-goals**

- No personality / values inference.
- No LLM-authored patterns. Models may rewrite a label; they may not add a key.
- No new storage engine. SurrealDB only.
- No commit-detail panel and no document editor. Evidence for commits and notes is a
  list, not a new viewer.
- No change to the team-wide Cursor MCP policy block. These surfaces work through the
  digest, CLI, and local UI even when MCP is blocked.

## Where we are today

Grounded in the shipped code, so the gap is precise.

| Surface | Today |
|---|---|
| Engine | Four extractors in `src/patterns/engine.ts`: languages, activity rhythm, recurring decisions, commit conventions. |
| Identity | `pattern.key` is global (`tech:language:typescript`). No `scope`. |
| Labels | Statistics: "Works in Markdown (62% of tracked work)". |
| Digest | One "Ways of working" block at the top of `~/.cursor/rules/memorcy.mdc`, cap 5, global top-score. Per-project session lists below it do not get patterns. |
| `session_resume` / `memorcy resume` | Recent sessions, files, decisions, prompts. No patterns. |
| MCP `profile` | Same global list as the CLI. |
| Profile tab | Lists patterns. `onSelectSession` is unused. The header project filter is ignored. |
| Evidence | Stored (`evidence` edges, cap 25). CLI `profile --why <key>` prints them. HTTP and UI do not. |
| Recompute | `clearPatterns` runs `DELETE evidence; DELETE pattern;` then writes fresh nodes. Any flag stored *on* a pattern would be wiped. |
| Pin | `memorcy pin` only hits `session` and `document`. |
| Commands | Architecture defines `command` nodes and a `ran` edge. `writeSession` never creates them. The Cursor adapter never emits `kind: "command"`. `live.ts` already *reads* `->ran->command`, so the query is waiting on ingest. |

Worked failure: global language mix. Notes and `.md` files dominate share, so a C++
repo's digest still leads with Markdown. `session_resume --project home-me-kvstore`
does not correct that, because it never sends patterns at all.

```mermaid
flowchart LR
  subgraph today["Today"]
    E["4 extractors, global only"] --> P["pattern nodes"]
    P --> D["digest: 5 statistic lines"]
    P --> U["Profile tab: list, no evidence"]
    R["session_resume"] -. no patterns .-> X["sessions / files only"]
  end
```

---

## Shared data model (all four slices)

These fields are the foundation. Slices 1 and 3 both need them; 2 and 4 consume them.

### `pattern` additions

Existing fields stay. Additive:

| Field | Type | Meaning |
|---|---|---|
| `scope` | string | `"*"` for global, or a project id (see below) |
| `action` | string | Standing instruction for agents. Digest and resume prefer this over `label`. |
| `muted` | bool | Denormalized at write time from prefs, so listing queries stay simple. **Must be `DEFINE FIELD … DEFAULT false`** (see below). |
| `pinned` | bool | Same. `DEFAULT false`. |

**Scope is the raw `session.project` value, not a shortened name.** Cursor names
projects by slugified path, so the real ids are `home-me-kvstore`,
`home-me-memorcy`, not `kvstore` / `memorcy`. The digest groups sessions with
`s.project`, git commits store `project = repo.slug`, and `slugify` maps
`/home/me/memorcy` to `home-me-memorcy`. Pattern `scope` **must equal that same
string** or the per-project digest stanza and its pattern lines will not line up.
Examples in this spec use the real form.

`key` stays unique. Scope is a suffix on the key, appended **after** any truncation:

- Global: `tech:language:cpp`
- Project: `tech:language:cpp@home-me-kvstore`

Truncation order matters. `recurringDecisions` builds
`` `recurring:${normKey(text)}`.slice(0, 90) `` today. The scope suffix must be
added to the already-truncated body (`${body.slice(0, 90)}@${scope}`), never by
slicing the whole thing, or a long decision key loses its `@scope` and collides
across projects. `normKey` strips `@` from decision text, so splitting a stored key
on its **last** `@` recovers `(body, scope)` unambiguously.

The unique index on `key` does not change.

`label` remains the human statistic ("C++ in 71% of tracked work in
home-me-kvstore"). `action` is what a fresh agent should treat as a default
("In this repo prefer C++; do not introduce a new language unless asked").

**Field defaults (required).** Add `muted` and `pinned` to the schema with
`DEFAULT false`. An unset field is `NONE` in SurrealDB, and `NONE = false` is false,
so a plain `WHERE muted = false` would hide every freshly written pattern. Either
default the fields or filter with `muted != true`. This spec assumes the defaults
plus `muted != true` for safety.

### `pattern_pref` table (new)

Curation **must not** live only on `pattern`, because hourly recompute deletes those
rows. Prefs are a separate table the engine reads after it writes drafts.

| Field | Type | Meaning |
|---|---|---|
| `key` | string | Pattern key, including `@scope` when the pref is scoped |
| `state` | string | `pin` \| `mute` \| `default` |
| `action` | option\<string\> | Optional override of the generated `action` text |
| `updated_at` | datetime | Last human edit |

Index: unique on `key`.

A pref on the **unsuffixed** key (`tech:language:markdown`) applies to every scope of
that pattern. A pref on `tech:language:markdown@home-me-kvstore` applies only
there. More specific wins. To resolve a pattern's effective state, look up its full
key first, then the body before the last `@`; the first hit wins.

### Profile roll-up

Keep `profile:current` for the global slice. Add one roll-up per project that
produced at least one kept pattern. **Do not build the record id by string
interpolation** — real scopes contain hyphens (`home-me-kvstore`), and
`profile:home-me-kvstore` parses as subtraction, not a record id. Use
`type::thing('profile', $scope)` (or backticks) so the id is
`` profile:`home-me-kvstore` ``. `session_resume` reads the project roll-up
first, then fills remaining slots from `profile:current` without duplicating the
same unsuffixed key.

### Score as a soft constraint

Surfaces print a one-line legend. The engine does not enforce it; the agent (or
you) does.

| Score | How to treat `action` |
|---|---|
| `< 0.5` | Hint. Fine to ignore. |
| `0.5 .. 0.8` | Default unless the user says otherwise. |
| `>= 0.8` | Strong default. Contrast before fighting it (for example `feat:` prefixes vs capitalized subjects). |

### What `clearPatterns` may delete

Still: `DELETE evidence; DELETE pattern;`. Never `pattern_pref`. After upsert, copy
each pref's `state` onto its pattern row (`muted`/`pinned`) so listing can filter
with `muted != true`.

### Read paths must union pinned rows

`topPatterns` today is `ORDER BY score DESC LIMIT $limit`. A pinned pattern with a
low score falls off that read even though it exists. Every surface that reads a
capped list must union pinned rows on top of the score-ranked page, then de-dupe.
Pinning cannot be a write-time sort alone.

---

## Slice 1 — Project-scoped profiles and actionable labels

### What changes

Each extractor runs twice: once over all evidence (`scope = "*"`), once per project.
One project gate governs whether the per-project pass runs at all: the project must
clear `MEM_PATTERNS_MIN_PROJECT_SESSIONS` (default 5) ready sessions. Inside that
pass, each extractor's existing floor still applies (languages support ≥ 2,
rhythm ≥ 5, commits ≥ 10, recurring decisions ≥ 3). Two gates, in that order: the
project gate first, then the per-extractor floor.

The digest stops treating "Markdown 62%" as a universal law. Each `## <project>`
block in the rule file may carry up to `MEM_PATTERNS_PROJECT_LIMIT` (default 3)
project-scoped actions. The top "Ways of working" block stays, but it uses
**global** patterns after a docs-vs-code split (below).

`session_resume` and MCP `session_resume` grow a `patterns` array: project-scoped
first, then global fillers, muted dropped, pinned always included.

### Action templates

Deterministic, per extractor. `label` stays for the Profile tab; `action` is what
digest / resume / MCP send to an agent.

| Extractor | `label` (statistic) | `action` (instruction) |
|---|---|---|
| Language | "Works in C++ (71% of tracked work in home-me-kvstore)" | "In this repo prefer C++; do not introduce a new language unless asked." |
| Docs language (global only) | "Writes Markdown (62% of tracked files)" | "Specs and notes are Markdown; that is not a coding-language preference." |
| Rhythm | "Most active in the afternoon" | "Most sessions start in the afternoon. Not a constraint." |
| Commit style | "Commit style: capitalized subject, no prefixes" | "Commit messages: capitalized subject, no `type:` prefixes." |
| Recurring decision | (tightest observed text) | Same text, prefixed "Standing decision:" or "Known trap:" by kind. |
| Commands (slice 2) | "Uses `rg` more than `grep`" | "Search the tree with `rg`, not `grep`." |
| Libraries (slice 2) | "SurrealDB in 40% of memorcy file hits" | "In this repo the store is SurrealDB; do not add a second database unless asked." |
| Layout (slice 2) | "Source under `src/`, tests alongside" | "Put new code under `src/<area>/`. Colocate tests with the source." |

Global tech extractor **splits** non-code extensions out of the primary-language
ranking: `md`, `markdown`, `rst`, `org`, `txt`, plus data/config `json`, `yaml`,
`yml`. These are already in the engine's `EXT_LANG` map, so the split is a
classification tag on those entries, not a new parser. They may still produce a
`tech:docs:markdown` pattern. That pattern is allowed in the global digest; it is
not allowed to outrank a coding language in a project that has one.

### Digest shape

```text
## Ways of working  (inferred, 2026-09-01)
_Scores: <0.5 hint, ≥0.8 strong default. Mute a line with: memorcy profile mute <key>_

- → In this machine prefer TypeScript for new UI work.  [score 0.72, 34 sessions]
- → Commit messages: capitalized subject, no type: prefixes.  [score 0.91, 1374 commits]
- ⚠ Known trap: SurrealDB rocksdb cold start on reboot.  [score 0.55, 3 sessions]

## home-me-kvstore
- → In this repo prefer C++; do not introduce a new language unless asked.  [score 0.81]
- **session title** (2026-08-31)
  - …
```

The project heading is the raw `session.project` string, so the pattern stanza
lands under the same heading `groupByProject` already emits. Any mismatch here means
the actions render under a heading with no sessions, or not at all.

Cap rules:

- Global block: `MEM_PATTERNS_DIGEST_LIMIT` (still 5), after mute, pinned first.
- Per-project stanza: `MEM_PATTERNS_PROJECT_LIMIT` (default 3), only if that project
  already has a session section in the digest (no orphan pattern headings).

### `session_resume` shape

Today the tool returns an array of sessions. Additive field on the payload (object,
not a breaking array-only return):

```json
{
  "project": "home-me-kvstore",
  "patterns": [
    { "key": "tech:language:cpp@home-me-kvstore", "action": "In this repo prefer C++…", "score": 0.81, "support": 40, "bind": "default" }
  ],
  "sessions": [ "…existing rows…" ]
}
```

`bind` is `hint` | `default` | `strong` from the score table. MCP `profile` gains
`project?: string`. When set, it returns the merged project+global list the resume
path uses. `topPatterns` grows a scope argument for this: the merged read filters
`scope IN ['*', $project]` alongside the existing `kind` filter, then unions pinned
rows (see the read-path note above).

CLI: `memorcy resume --project home-me-kvstore` prints patterns first, then
sessions. `memorcy profile --project home-me-kvstore` lists scoped keys.

### Profile UI

Honor the existing project dropdown. `GET /api/profile?project=home-me-kvstore`
returns the merged list. With no project, global only (plus a note if project-scoped
rows exist: "12 more patterns scoped to projects — pick a project").

### Worked example

Evidence: 218 sessions. `home-me-kvstore` is almost all `.cpp`. The notes vault is
almost all `.md`. Commits globally use capitalized subjects (1374).

After slice 1:

- Global digest: TypeScript/C++ as coding languages if they clear share among
  non-doc files; Markdown as `tech:docs`, not as "you are a Markdown engineer";
  commit style unchanged.
- `session_resume` for `home-me-kvstore`: C++ action + commit style (global
  filler) + any project gotchas. No Markdown-as-language line.
- Profile tab with that project selected: C++ leads. With All projects: both scopes
  visible, grouped.

### Configuration (slice 1)

| Variable | Default | Description |
|---|---|---|
| `MEM_PATTERNS_PROJECT_LIMIT` | `3` | max pattern lines under each digest project heading |
| `MEM_PATTERNS_MIN_PROJECT_SESSIONS` | `5` | skip per-project extractors below this session count |

Existing `MEM_PATTERNS_DIGEST_LIMIT` still caps the global block.

---

## Slice 2 — Commands, libraries, layout

Three extractors, same confidence + recency + evidence contract as Layer 2.

Commands cannot run on an empty `command` table. Ingest is a prerequisite, not a
separate product.

### 2a. Command ingest (prerequisite)

Architecture already names `session -ran-> command`. It is not wired, and wiring it
is more than a branch on an existing event. Three real pieces:

1. **Parse.** The Cursor adapter's `extractText` reads only
   `message.content[].text`; tool-call lines are kept in `raw` and otherwise
   ignored. So the adapter must learn a second shape: recognize tool invocations
   whose name is a shell runner (`Shell`, `Bash`, `run_terminal_cmd`, plus the
   current Cursor tool schema) and emit `kind: "command"` with `text` = the command
   string. Chat lines stay `prompt` / `response`. Log unrecognized tool names at
   debug so the alias list can grow from real transcripts.
2. **Persist.** In `writeSession`, on `e.kind === "command"` (or a ref with
   `kind === "command"`), upsert `command{text}` and `RELATE session->ran->command`,
   and push the text into `SessionForSummary.commands` (today always `[]`).
3. **Idempotency.** `clearSessionContent` drops `contains` / `touched` / `decided`
   but **not** `ran` (confirmed in code). Extend it to delete `ran` the same way, or
   re-ingest duplicates commands.

**Timestamp caveat.** The adapter stamps every event with the session birthtime, so
per-command recency is really per-session. Good enough for "do they use `rg`"; do
not promise finer command timing.

**Backfill caveat.** `syncChanged` only re-reads sessions whose mtime moved, so
historical commands appear only after a full `backfill` (or after each session is
next touched). The verify step below assumes a backfill has run.

If a corpus has no command events after this, the commands extractor returns
nothing. No fake patterns from prose that merely mentions `npm`.

Heuristic fallback, **off by default** (`MEM_PATTERNS_CMDS_FROM_PROSE=false`): if
ingest is empty, scan prompt text for fenced `bash`/`sh` blocks and lines starting
with `$ `. Too noisy for v1 unless you turn it on.

### Commands extractor

Reads `session ->ran-> command.text` (and the session's `project`, `started_at`).

Normalize: take argv0 (and argv1 when argv0 is `sudo`, `npx`, `git`, `npm`, `cargo`,
`python`, `python3`). Map aliases: `rg` vs `grep`, `pytest` vs `python -m pytest`.

Emit `tech` (or `convention` when it is a style choice) only for pairs or tools
with support ≥ 5 after recency:

| Situation | key | action |
|---|---|---|
| `rg` count ≥ 3× `grep` | `tech:cmd:search` | "Search the tree with `rg`, not `grep`." |
| test runner majority | `tech:cmd:test` | "Tests in this repo: `pytest`." (example) |
| package runner | `tech:cmd:node` | "Install and run with `npm`, not `yarn`." |

Do not emit a pattern for a one-off binary. Cap evidence at 25 most recent command
rows, same as today.

### Libraries extractor

We do not store file contents for every touched path. Infer from **path tokens**
and a small catalog, optionally from known manifest filenames present on `file`
nodes.

Catalog (code, not a network call): token or path segment → library. Examples:
`surrealdb`, `react`, `zod`, `gtest`, `redisson`, `catch2`, `nlohmann`, `boost`,
`vite`, `tailwind`. Match case-insensitive path segments and filenames
(`CMakeLists.txt`, `package.json`, `Cargo.toml`, `pyproject.toml`,
`requirements.txt`, `go.mod`).

Share denominator is files that matched *any* catalog entry, not all files (or
Markdown wins again). The label must name that denominator so it is not misread as a
share of the whole repo: "SurrealDB in 40% of catalog-matched files
(home-me-memorcy)". A tiny match set reads as 100% honestly this way. Minimum
support 3. Kind `tech`. Key `tech:lib:surrealdb` /
`tech:lib:surrealdb@home-me-memorcy`.

Action: "In this repo the store is SurrealDB; do not add a second database unless
asked." Generic template: "This project uses {name}; do not add a competing
library unless asked."

Out of scope for v1: parsing `package.json` contents from disk during the pattern
tick. Path+filename is enough to start; a later pass can read manifests from
`MEM_GIT_ROOTS` if the catalog is too thin.

### Layout extractor

Per project (global layout is usually meaningless).

Among `file.path` values linked via `touched` or `changed` in that project:

Keys use `@⟨scope⟩` where scope is the raw `session.project` string, e.g.
`convention:layout:src@home-me-memorcy`.

| Signal | Pattern |
|---|---|
| ≥ 50% of code files under `src/` | `convention:layout:src` — "Put new code under `src/<area>/`." |
| tests next to sources (`foo.test.ts` beside `foo.ts`, or `foo_test.cpp`) vs `__tests__/` vs `test/` vs `tests/` | `convention:layout:tests` |
| headers in `include/` vs beside `.cpp` | `convention:layout:headers` |
| specs in `doc/` or `docs/` | `convention:layout:docs` |

Need at least 20 files in the project. Kind `convention`. Weak global layout
patterns are not written (`scope = "*"` skipped for this extractor).

### Engine wiring

`computePatterns` appends the three extractors. Same min-score and half-life.
Kind metadata in the Profile tab already has a "Conventions" blurb that mentions
layout; add "Libraries" under Tech, and command patterns land in Tech.

### Configuration (slice 2)

| Variable | Default | Description |
|---|---|---|
| `MEM_PATTERNS_COMMANDS` | `true` | run the commands extractor |
| `MEM_PATTERNS_LIBS` | `true` | run the libraries extractor |
| `MEM_PATTERNS_LAYOUT` | `true` | run the layout extractor |
| `MEM_PATTERNS_CMDS_FROM_PROSE` | `false` | fallback: mine `$ ` / fenced bash from prompts |

---

## Slice 3 — Pin and mute

### What changes

Inference proposes. You curate. Without this, "Markdown 62%" will keep coming back
every hour even after slice 1, if some global mix still supports it.

States:

| State | Effect on recompute | Effect on surfaces |
|---|---|---|
| `default` | Engine score as computed | Shown if it passes min-score and caps |
| `pin` | Still recomputed; never pruned for min-score; sorted first | Always in digest / resume / Profile, even if score is low |
| `mute` | Still recomputed (so unmute is instant) | Hidden from digest, resume, MCP `profile` default, Profile default list |

Muted rows remain in the DB. CLI `profile --all` and Profile "Show muted" reveal
them. `score` continues to update so you can see whether the signal died.

**What pin cannot do.** Pin protects against the `minScore` filter and the digest
caps, and it forces the row to the front of capped reads. It cannot resurrect a
pattern the extractor stopped emitting. If a pinned language falls below its
extractor floor (support ≥ 2) it is never drafted, so there is nothing to keep.
Pin is "always surface this while it exists", not "fabricate it when the evidence
is gone".

Optional `pattern_pref.action` overrides generated `action` when pinned. Example:
you pin commit style but rewrite the instruction to mention the git-committer
skill. Mute does not need an action.

### CLI

```text
memorcy profile                 # list, each row prefixed with a short index [1], [2], …
memorcy profile pin   <key|#>
memorcy profile mute  <key|#>
memorcy profile unpin <key|#>   # back to default (also unmute)
memorcy profile muted           # list muted keys
memorcy profile --all           # include muted
memorcy profile --why <key|#>   # unchanged: evidence
```

`key` is the full key (`tech:language:markdown` or
`tech:language:markdown@home-me-notes`). Some keys are long (recurring
decisions run to ~90 chars), so `memorcy profile` prints a stable per-listing index
and pin/mute/unpin/--why also accept that `#`. The index is positional within one
listing, not persisted; scripts should use the key.

Do **not** overload `memorcy pin`, which resolves a search query to a session or
note. Pattern keys are explicit.

### HTTP (narrow write)

`src/serve/server.ts` is read-only today. Slice 3 adds one loopback write:

- `POST /api/profile/pref`  `{ "key": "tech:language:markdown", "state": "mute" }`
- `GET /api/profile` already exists; include `muted` / `pinned` on each row.

Still loopback-only, still no auth. Document the exception next to "No writes".
No other tables become writable.

### UI

Each pattern row: Mute and Pin. Muted section collapsed at the bottom. Pin shows
a marker. After click, POST then refresh the list. Digest updates on the next
mdc export (daemon already rewrites on interval); forcing an export from the
button is not required for v1.

### Digest legend

One line, as in slice 1: how to mute. If every global pattern is muted, omit the
Ways of working block rather than printing an empty heading.

### Worked example

You mute `tech:language:markdown` (unsuffixed). Every `tech:language:markdown@*`
line disappears from digest, resume, and the default Profile list. You pin
`convention:commit`. That line stays in the global digest even if a later month
has fewer commits. Hourly recompute still refreshes its support count.

---

## Slice 4 — Evidence click-through

### What changes

CLI `--why` already loads evidence. The Profile tab does not. A support badge
without the rows behind it looks like a guess.

### API

`GET /api/profile/evidence?key=convention:commit`

Extend `patternEvidence` in `src/core/queries.ts`. It currently selects only
`type`, `id`, `title`. The payload below adds `ts`, `project`, and a parent
`session` for decisions, so the query must select those columns too — "reuse" here
means "extend the existing function", not call it unchanged. Return:

```json
{
  "key": "convention:commit",
  "support": 1374,
  "shown": 25,
  "items": [
    { "type": "commit", "id": "…", "title": "Fix mcp lazy connect", "ts": "…" },
    { "type": "session", "id": "…", "title": "…", "project": "memorcy", "ts": "…" },
    { "type": "decision", "id": "…", "title": "…", "session": "…" }
  ]
}
```

`shown` vs `support` makes the cap honest. Evidence upsert already stores at most
25 ids; do not silently pretend the list is complete.

**Decision locked (see rollout phase 1):** `upsertPattern` stores the **most-recent
25** ids, not the first 25 in extractor order. Otherwise commit-style click-through
is stuck on the oldest history out of 1374 commits. This changes the slice-4 payload
from "arbitrary 25" to "latest 25", which is what a reviewer expects to see.

### UI

Click a pattern row to expand (not navigate away). Fetch evidence once, cache
per key.

| Evidence type | Click |
|---|---|
| `session` | Open the existing `SessionPanel` (`onSelectSession` is already plumbed and unused). |
| `decision` | Show the text in the expansion; if the query can return a parent session id, that row is also clickable. |
| `commit` | Show message + date in the expansion. No commit panel in v1. |
| `document` | Show title/path. No editor. |
| `command` | Show `text` in a mono line. |
| `file` | Show path. |

Empty evidence: "No citations stored (support is a count; evidence cap is 25)."

ProfileView already accepts `onSelectSession`. Wire it.

### MCP / CLI

No new MCP tool. `profile --why` stays. MCP `profile` may add optional
`why: string` later; not required for this slice.

---

## How the four slices compose

```mermaid
flowchart TB
  subgraph ingest["Ingest gap closed in 2a"]
    T["Cursor tool payloads"] --> C["command nodes + ran edges"]
  end
  subgraph engine["Pattern engine"]
    EX1["existing 4 extractors"]
    EX2["commands / libraries / layout"]
    EX1 --> D["drafts with scope + action"]
    EX2 --> D
    C --> EX2
  end
  D --> PREF["apply pattern_pref"]
  PREF --> P["pattern nodes + profile:current + profile:slug"]
  P --> DIG["digest: global actions + per-project lines"]
  P --> RES["session_resume patterns array"]
  P --> UI["Profile: filter, pin/mute, expand evidence"]
```

Mute and pin apply after extractors, before surfaces. Scope is computed inside
extractors. Evidence edges are unchanged besides being listed in the UI.

## Privacy and safety

- Same local-by-default rule as Layer 2. No new network.
- `pattern_pref` is as sensitive as the profile. It stays in the local DB.
- Serve writes are loopback-only and limited to prefs.
- Command text can contain secrets. Existing ingest scrubbing must run on
  `command.text` the same way it runs on prompts, once 2a persists commands.
- Action strings go into `~/.cursor/rules/memorcy.mdc`, which every chat loads.
  Keep them short. Never put file contents or command argv tails in `action`.

## Rollout plan

Each phase is independently verifiable. Suggested implement order matches
dependencies, not slice numbers.

1. **Schema + prefs + scope/action fields.** `pattern.scope`, `pattern.action`,
   `pattern.muted`/`pinned` with `DEFAULT false`, `pattern_pref`; copy pref state
   onto rows after recompute; switch `upsertPattern` to keep the most-recent 25
   evidence ids. CLI pin/mute/unpin against *existing* global keys, plus the
   listing index. *Verify:* mute Markdown; `memorcy profile` hides it (and a plain
   list still shows fresh rows, i.e. the `muted != true` filter is correct);
   `memorcy patterns` recompute, and it stays muted.
2. **Action templates + project-scoped extractors** on the current four
   extractors, keyed on the raw `session.project` scope; per-project roll-ups via
   `type::thing('profile', $scope)`. Digest per-project lines. `session_resume`
   wrapped as an object with a `patterns` array. Profile `?project=`. *Verify:*
   `memorcy resume --project home-me-kvstore` leads with C++, not Markdown;
   digest `## home-me-kvstore` has an action line under the same heading its
   sessions use.
3. **Command ingest (2a)** — adapter tool-payload parsing, `writeSession` persist,
   `clearSessionContent` drop `ran`, then a `backfill` — then commands / libraries /
   layout extractors. *Verify:* after backfill, a session that ran `rg` has a `ran`
   edge; after `memorcy patterns`, `tech:cmd:search` or a lib/layout key appears
   with evidence.
4. **Evidence click-through.** `GET /api/profile/evidence` + expand in Profile.
   *Verify:* click commit-style → list of commit subjects; click a session row →
   SessionPanel.
5. **Profile UI pin/mute** (POST) once the CLI path is trusted.

Slices 1 and 3 can ship before 2. Slice 4 can ship any time after evidence exists;
it does not depend on new extractors.

## Risks and open questions

- **Resume payload shape.** Today MCP `session_resume` returns a bare array.
  Wrapping `{ project, patterns, sessions }` is a breaking change for anything
  that already calls it. Open question: wrap (clean) vs add a parallel
  `session_resume_v2`. Recommendation: wrap. Nothing production-side consumes
  this yet beyond the CLI JSON dump; MCP is blocked by team policy anyway.
- **Command parser brittleness.** Cursor tool JSON shapes change, and the adapter
  currently discards tool lines entirely. Open question: how many name aliases to
  support in v1. Recommendation (folded into 2a): log unrecognized tool names at
  debug; ship Shell/Bash/run_terminal_cmd; extend from logs.
- **Library catalog bias.** A fixed list will miss stacks. Open question: user
  overlay file vs waiting for manifest parsing. Recommendation: in-code catalog
  plus `MEM_PATTERNS_LIBS_EXTRA=foo,bar` CSV for v1.
- **Serve writes.** Narrow POST vs CLI-only curation. Recommendation: both. UI
  without POST means mute stays a terminal-only trick, which fights slice 4's
  "the Profile tab is where you inspect this."
- **Digest length.** Per-project actions add lines. Open question: 3 per project
  on top of 5 global may be long on a machine with many active projects.
  Mitigation: only projects already in the digest session list (already specified).

## Review checklist

- [ ] Scope is the raw `session.project` string; roll-up ids use
      `type::thing('profile', $scope)`, never interpolation.
- [ ] `pattern.muted`/`pinned` have `DEFAULT false`; reads filter `muted != true`.
- [ ] Pinned rows are unioned into capped reads; pin does not fabricate dropped
      patterns.
- [ ] `@scope` is appended after key truncation; prefs split on the last `@`.
- [ ] Bare-array `session_resume` wraps into `{ project, patterns, sessions }`.
- [ ] Unsuffixed mute applies to all scopes; scoped mute does not.
- [ ] Non-code extensions excluded from primary-language ranking.
- [ ] Libraries label states the catalog-matched denominator.
- [ ] `pattern_pref` survives `clearPatterns`.
- [ ] Serve POST for prefs is an accepted exception to read-only.
- [ ] Command ingest is real adapter work + backfill, not "extractor only".
- [ ] `upsertPattern` keeps the most-recent 25 evidence ids.
- [ ] Evidence UI: no new commit/document viewers.
- [ ] Caps: global 5, per-project 3, evidence 25 (most recent).
