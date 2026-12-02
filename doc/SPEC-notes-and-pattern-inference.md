# Spec — Notes as graph citizens, and ways-of-working inference

- **Status:** Layer 1+2 shipped; follow-on is [`SPEC-pattern-surfaces.md`](./SPEC-pattern-surfaces.md)
- **Author:** memorcy
- **Scope:** Two layers of new functionality on top of the existing daemon and graph
- **Related:** [`ARCHITECTURE.md`](./ARCHITECTURE.md), [`SPEC-pattern-surfaces.md`](./SPEC-pattern-surfaces.md)

## Summary

memorcy already ingests your standalone notes and files, but it treats them as flat
search text. It extracts no structure from them, computes no embeddings for them, and
never links them to the projects, files, or sessions they describe. This spec adds two
layers.

**Layer 1** turns notes into first-class graph citizens: it mines the same decisions,
gotchas, and TODOs from notes that it already mines from AI sessions, parses the
structure a note author relies on (headings, tags, checkboxes, `[[wikilinks]]`), links
each note by mention to the files and projects it names, and finally computes the note
embeddings the schema is already waiting for.

**Layer 2** adds inference *across* sessions, commits, and notes to derive how you tend
to work: your tech preferences, your workflow shape, your recurring decisions, and your
coding conventions. These become a small set of `pattern` nodes with confidence and
citations, surfaced in the always-applied digest and over MCP (Model Context Protocol,
the tool interface AI editors use).

Layer 1 is a contained win and a prerequisite for Layer 2, so it ships first.

## Goals and non-goals

**Goals**

- Extract structure and meaning from standalone notes, not just index their text.
- Connect notes into the graph so "related" and traversal reach them.
- Derive higher-order patterns (preferences, workflow, conventions) with provenance.
- Keep the deterministic-first, offline-by-default philosophy. Any LLM step is optional.

**Non-goals**

- No note editing or authoring UI. memorcy stays read-only over your data. (Editing is
  Obsidian's job; see the comparison that motivated this spec.)
- No writing back into your note files in this spec. A future "export session summaries
  to a vault" feature is out of scope here.
- No new storage engine. Everything lands in the existing SurrealDB graph.

## Where we are today

Grounded in the current code, so the gap is precise.

Notes flow through `NotesSource.discover()` → `syncDocuments()` → `upsertDocument()`.
Each file becomes a `document` node with `path`, `title` (first H1), `content`, `ext`,
`bytes`, and `source_mtime`. The content is indexed for BM25 full-text search
(`document_ft_content`). That is the whole pipeline.

Three concrete gaps:

1. **No inference.** The decision/gotcha/TODO miner (`extractDecisions` in
   `deterministic.ts`) runs only inside session enrichment. Notes never see it.
2. **No embeddings.** The schema defines `document.content_embedding` (an HNSW vector
   index), but nothing populates it. Semantic search over notes does not work today;
   only keyword search does.
3. **Graph-isolated.** `upsertDocument` only adds an `about → project` edge when a
   `project` is set, and the notes adapter never sets one. Notes land as disconnected
   nodes. The `tags` field exists but is never filled.

```mermaid
flowchart LR
  subgraph today["Today: notes are a dead end"]
    F["note file .md"] --> D["document node<br/>path, title, content"]
    D --> S["BM25 search only"]
    D -. no edges .-> X["(isolated)"]
  end
```

## Data model: current graph and proposed additions

The current graph (from `ARCHITECTURE.md` §3) has these node tables: `session`,
`project`, `repo`, `file`, `command`, `prompt`, `decision`, `document`, `commit`, plus
`code_entity`, `person`, `tool_call`. Edges include `about`, `touched`, `contains`,
`follows`, `decided` (session → decision), and `changed` (commit → file).

This spec adds a small number of edges and two node concepts. Nothing existing changes
shape.

```mermaid
erDiagram
  session ||--o{ decision : "decided"
  session ||--o{ file : "touched"
  session }o--|| project : "about"
  commit ||--o{ file : "changed"
  document ||--o{ decision : "decided (NEW)"
  document }o--o{ file : "mentions (NEW)"
  document }o--|| project : "about (NEW, by mention)"
  document ||--o{ document : "links (NEW, wikilinks)"
  pattern }o--o{ session : "evidence (NEW)"
  pattern }o--o{ commit : "evidence (NEW)"
  pattern }o--o{ decision : "evidence (NEW)"
```

New edges: `mentions`, `links`, and reuse of `decided`/`about` for documents.
New node table: `pattern`. Layer 2 also writes a single `profile` roll-up node.

---

## Layer 1 — Notes as first-class graph citizens

### What changes

A note stops being a text blob. On ingest it is parsed for structure, mined for
decisions, linked into the graph by what it mentions, and embedded for semantic search.

```mermaid
flowchart LR
  subgraph proposed["Layer 1: notes become connected, structured nodes"]
    F["note file .md"] --> P["parse structure<br/>H1..H3, #tags,<br/>[[wikilinks]], - [ ] tasks"]
    P --> D["document node<br/>+ tags, + headings"]
    P --> M["mentions: file paths,<br/>project names, repos"]
    P --> DEC["decisions / gotchas / TODOs<br/>(reuse extractDecisions)"]
    D --> E["embedding<br/>content_embedding"]
    M --> G1["document -mentions-> file"]
    M --> G2["document -about-> project"]
    DEC --> G3["document -decided-> decision"]
    P --> G4["document -links-> document"]
    D --> SRCH["BM25 + vector + graph"]
  end
```

### New fields and edges

On the `document` node (schemaless, so additive):

| Field | Type | Meaning |
|---|---|---|
| `tags` | `array<string>` | from `#tags` and YAML frontmatter `tags:` (field already exists, now populated) |
| `headings` | `array<string>` | H1..H3 outline, for structure and better titles |
| `content_embedding` | vector | now populated on ingest (index already exists) |
| `frontmatter` | object | parsed YAML frontmatter properties, if present |

New edges:

| Edge | From → To | Meaning | How it is derived |
|---|---|---|---|
| `mentions` | document → file | note names a file/path | path-like tokens matched against known `file` nodes |
| `about` | document → project | note belongs to a project | project slug in path, frontmatter, or mentioned repo |
| `decided` | document → decision | note states a decision/gotcha/TODO | reuse `extractDecisions` on note content |
| `links` | document → document | `[[wikilink]]` or relative markdown link | parse link targets, resolve to `document` nodes |

### Extraction pipeline

Each step is deterministic and cheap. All run on the daemon's existing notes tick.

1. **Structure parse.** Pull H1..H3 into `headings`. Prefer H1 as title (already done).
   Collect `#tags` and frontmatter `tags:` into `tags`. Store frontmatter as an object.
2. **Task extraction.** Markdown checkboxes become TODO decisions:
   `- [ ] wire embeddings` → `decision{kind: "todo", text: "wire embeddings"}`;
   `- [x] ...` is recorded as done, not surfaced as open.
3. **Decision mining.** Run `extractDecisions` (the same patterns used for sessions) over
   the note body. "We decided to use SurrealDB" → a `decision{kind:"decision"}` node.
4. **Mention linking.** Tokenize for path-like strings and known project/repo names.
   Match against existing `file` and `project` nodes and `RELATE` `mentions`/`about`.
   This is memorcy's version of Obsidian's "unlinked mentions."
5. **Wikilink linking.** Parse `[[Note Title]]` and relative `.md` links, resolve to
   `document` nodes, and `RELATE` `links`. Unresolved targets are recorded but not linked.
6. **Embedding.** When `MEM_EMBED` is not `none`, compute `content_embedding` so notes
   join semantic search and "related." With embeddings off, BM25 still works as today.

Idempotency mirrors sessions: re-reading a changed note replaces its derived decisions
and edges instead of duplicating them (keyed by the stable `document:⟨path⟩` id).

### Ingest flow

```mermaid
sequenceDiagram
  participant Daemon
  participant Notes as NotesSource
  participant DB as SurrealDB
  Daemon->>Notes: discover() changed files (mtime)
  loop each changed note
    Notes->>Notes: read() content
    Notes->>Notes: parse structure, tags, wikilinks, tasks
    Notes->>Notes: extractDecisions(content)
    Notes->>DB: upsertDocument(+tags,+headings,+frontmatter)
    Notes->>DB: RELATE mentions -> file
    Notes->>DB: RELATE about -> project
    Notes->>DB: RELATE decided -> decision
    Notes->>DB: RELATE links -> document
    opt MEM_EMBED != none
      Notes->>DB: set content_embedding
    end
  end
```

### Worked example

Input note `~/notes/memorcy/plan.md`:

```markdown
---
tags: [memorcy, architecture]
---
# Notes inference plan

We decided to reuse extractDecisions for notes instead of a new parser.
Gotcha: document.content_embedding is defined but never populated today.

- [ ] wire note embeddings
- [x] confirm notes are graph-isolated

See [[Architecture]] and src/adapters/notes.ts.
```

What Layer 1 produces:

- `document` node: `title = "Notes inference plan"`, `tags = ["memorcy","architecture"]`,
  `headings = ["Notes inference plan"]`, `content_embedding` set.
- `decided → decision`: one `decision` ("reuse extractDecisions for notes…"), one
  `gotcha` ("content_embedding is defined but never populated"), one open `todo`
  ("wire note embeddings").
- `mentions → file`: link to the `file` node for `src/adapters/notes.ts` (already in the
  graph from sessions/commits that touched it).
- `about → project`: link to project `memorcy` (from the path and frontmatter tag).
- `links → document`: link to the `Architecture` note if it exists.

Now a search for "note embeddings" returns this note *and* connects to the code file and
the session where you discussed it. That connection is the whole point.

### Configuration (Layer 1)

Layer 1 runs only on the **notes** corpus (`MEM_NOTES_ROOTS`, default `~/Notes`).
The home-wide **files** corpus (`MEM_FILES_ROOTS`, default `$HOME`) is searchable
content only: no structure, decisions, wikilinks, or mentions.

Reuses existing `MEM_NOTES_*` and `MEM_EMBED`. Additions:

| Variable | Default | Description |
|---|---|---|
| `MEM_NOTES_INFER` | `true` | run structure + decision extraction on notes |
| `MEM_NOTES_WIKILINKS` | `true` | parse `[[links]]` and markdown links into `links` edges |
| `MEM_NOTES_MENTIONS` | `true` | link notes to files/projects they name |
| `MEM_FILES` | `true` | index markdown/text under `MEM_FILES_ROOTS` for search |
| `MEM_FILES_ROOTS` | `$HOME` | home-wide file trees; skips note vaults |
| `MEM_FILES_INTERVAL_MS` | `1200000` | files walk cadence (20 min) |

### Surfaces (Layer 1)

- **Search / recall / ask** already read decisions and documents, so mined note
  decisions appear immediately, with citations.
- **Related** (shared-file co-occurrence) now reaches notes, because notes have
  `mentions → file` edges.
- **Web UI graph** shows notes connected instead of floating.
- **Digest** stays session-first by default. Pinned notes (`document.pinned = true`) may
  optionally contribute a short "Relevant notes" line per project (off by default).

---

## Layer 2 — Ways-of-working and preference inference

### Concept

Layer 1 answers "what is in this note." Layer 2 answers "how does this person work,"
by aggregating signals across many sessions, commits, and notes into a few `pattern`
nodes. Frequency alone is not a preference, so every pattern carries a confidence score,
a recency weight, and links to the evidence that supports it.

```mermaid
flowchart TB
  subgraph inputs["Evidence already in the graph"]
    S["sessions + prompts"]
    C["commits"]
    T["touched / changed files"]
    DEC["decisions / gotchas / todos"]
    N["notes (from Layer 1)"]
  end
  inputs --> AGG["pattern engine<br/>(deterministic aggregation)"]
  AGG --> P1["tech preferences"]
  AGG --> P2["workflow shape"]
  AGG --> P3["recurring decisions"]
  AGG --> P4["conventions"]
  P1 & P2 & P3 & P4 --> PN["pattern nodes<br/>+confidence +evidence"]
  PN --> OUT1["digest: Ways of working"]
  PN --> OUT2["MCP: profile tool"]
  PN -.optional narration.-> LLM["LLM phrasing only"]
```

### Data model (Layer 2)

New `pattern` node table:

| Field | Type | Meaning |
|---|---|---|
| `kind` | string | `tech` \| `workflow` \| `recurring_decision` \| `convention` |
| `key` | string | stable identity, e.g. `tech:language:typescript` |
| `label` | string | human phrasing, e.g. "Works mostly in TypeScript" |
| `score` | number | confidence 0..1 after recency weighting |
| `support` | number | count of distinct evidence items |
| `window` | object | first_seen / last_seen timestamps |
| `updated_at` | datetime | last recompute |

New edge `evidence`: `pattern → session | commit | decision | document`. This is what
lets any claim be traced back, the same discipline `recall`/`ask` use with citations.

A single `profile` node holds the current roll-up (top patterns per kind) for fast
digest and MCP reads.

### Signal extractors (deterministic)

Each extractor is a pure function over graph rows. Examples show the kind of output.

| Extractor | Reads | Produces | Example label |
|---|---|---|---|
| Language / library use | `file.language`, commit-changed files, prompt keywords | `tech` patterns | "TypeScript in 82% of touched files" |
| Tooling | `command.text` frequencies | `tech` patterns | "Uses `rg` and `npm`, rarely `grep`" |
| Workflow sequence | `follows` chains, prompt kinds, session order | `workflow` patterns | "Typical flow: plan, then implement, then test" |
| Activity rhythm | `session.started_at` | `workflow` patterns | "Most active late evening" |
| Recurring decisions | cluster `decision` text (embedding or n-gram) | `recurring_decision` | "Repeatedly picks deterministic-first, LLM optional" |
| Commit conventions | `commit.message` shape | `convention` patterns | "Commit style: capital verb, no colons" |
| Layout conventions | `file.path` structure | `convention` patterns | "Source under `src/<area>/`, tests alongside" |

Deterministic counts and co-occurrence produce all of these. Clustering recurring
decisions uses the note/decision embeddings when `MEM_EMBED` is on, and falls back to
normalized n-gram overlap when it is off.

### Optional LLM narration

When `MEM_ENRICH` names a model, an optional pass rewrites the deterministic aggregates
into readable sentences. It is phrasing only. It may not introduce a pattern that the
aggregates do not support, and it must keep the evidence links. With no model configured,
the deterministic `label` is used as-is.

### Confidence, provenance, decay

- **Confidence** combines support count and consistency. A tech used in 5 of 200 files
  is weak; used in 160 of 200 is strong.
- **Recency decay.** Evidence is weighted by age (for example a half-life of 90 days), so
  a tool you dropped six months ago fades. Patterns below a floor score are pruned.
- **Provenance.** Every pattern links to its evidence, so the digest and MCP can show
  "based on 34 sessions and 210 commits," and a reviewer can click through.

### Computation cadence

Pattern inference is heavier than per-note work, so it runs on a slow timer, not every
tick.

```mermaid
sequenceDiagram
  participant Daemon
  participant DB as SurrealDB
  participant PE as Pattern engine
  Daemon->>Daemon: pattern timer fires (e.g. hourly)
  Daemon->>PE: recompute()
  PE->>DB: read sessions, commits, decisions, notes
  PE->>PE: run extractors, weight by recency
  PE->>DB: UPSERT pattern nodes + evidence edges
  PE->>DB: UPSERT profile roll-up
  Daemon->>DB: export digest (Ways of working block)
```

### Output surfaces (Layer 2)

- **Digest.** A new "Ways of working" block near the top of `~/.cursor/rules/memorcy.mdc`,
  capped to a few high-confidence lines, so a fresh chat knows your defaults.
- **MCP.** A new `profile` tool returns the current patterns (optionally filtered by
  kind), each with its evidence ids.
- **CLI.** `run.sh cli profile` prints the same, with `--kind` and `--why <key>` to show
  evidence.
- **Web UI.** A "Profile" panel listing patterns with click-through to evidence.

### Worked example (digest block)

```text
## Ways of working  (auto-inferred, 2026-08-26)
→ Works mostly in TypeScript (82% of touched files)          [34 sessions]
→ Prefers deterministic-first, LLM optional                  [7 decisions]
→ Typical flow: plan → implement → verify                    [21 sessions]
⚠ Recurring gotcha: SurrealDB rocksdb cold start on reboot   [3 sessions]
☐ Commit style: capital verb, no colons                      [210 commits]
```

Each line is one pattern; the bracket is its support count and links to evidence.

### Configuration (Layer 2)

| Variable | Default | Description |
|---|---|---|
| `MEM_PATTERNS` | `true` | compute ways-of-working patterns |
| `MEM_PATTERNS_INTERVAL_MS` | `3600000` | recompute cadence (1 hour) |
| `MEM_PATTERNS_HALFLIFE_DAYS` | `90` | recency decay half-life |
| `MEM_PATTERNS_MIN_SCORE` | `0.3` | prune patterns below this confidence |
| `MEM_PATTERNS_IN_DIGEST` | `true` | include the "Ways of working" digest block |
| `MEM_PATTERNS_DIGEST_LIMIT` | `5` | max lines in that block |

---

## MCP and CLI surface additions

| Interface | New | Purpose |
|---|---|---|
| MCP tool | `profile(kind?)` | return inferred patterns with evidence ids |
| CLI | `profile [--kind k] [--why key]` | print patterns and their evidence |
| CLI | `notes --infer` | force a structure+decision pass over notes |

Existing MCP tools (`memory_search`, `memory_get`, `graph_query`, `session_resume`) gain
notes and patterns for free, because both are just new nodes and edges in the same graph.

## Privacy and safety

- **Local by default.** No new network calls. The optional LLM narration uses whatever
  `MEM_ENRICH` is already set to (local Ollama, or an API the user chose).
- **A profile is sensitive.** "Ways of working" is more revealing than raw logs, so it
  stays in the local DB, honors the existing secret-scrubbing on ingest, and can be
  disabled with `MEM_PATTERNS=false`.
- **Note secrets.** The existing secret-file filter (`.env`, `*.pem`, `id_rsa`, …) and
  size cap still apply before any note is read.

## Rollout plan

Each phase is independently verifiable.

1. **Note structure + linking.** Parse headings/tags/wikilinks, add `mentions`/`about`/
   `links` edges. *Verify:* a note shows connected in the graph UI and appears in a
   related-session lookup.
2. **Note decision mining.** Reuse `extractDecisions` and checkbox tasks on notes.
   *Verify:* a plan's "we decided…" line becomes a searchable `decision`.
3. **Note embeddings.** Populate `content_embedding`. *Verify:* a semantic query with
   `MEM_EMBED=ollama` returns a note by meaning, not keyword.
4. **Pattern engine (deterministic).** Tech, workflow, recurring decisions, conventions,
   with confidence and evidence. *Verify:* `cli profile` lists patterns with correct
   evidence counts.
5. **Digest + MCP + UI surfaces.** "Ways of working" block, `profile` tool, UI panel.
   *Verify:* a fresh chat's rule file shows the block; the MCP tool returns it.
6. **Optional LLM narration.** Phrasing-only pass behind `MEM_ENRICH`. *Verify:* labels
   read naturally and still carry evidence links.

## Risks and open questions

- **False patterns.** Aggregates can be confidently wrong. Mitigation: minimum support,
  recency decay, and always-visible evidence. Open question: default thresholds.
- **Mention ambiguity.** A short filename can match many `file` nodes. Open question:
  require path segments or project scope before linking.
- **Digest noise.** The "Ways of working" block competes with recent-session lines for
  space. Open question: fixed cap versus relevance-ranked mixing.
- **Decision clustering quality without embeddings.** N-gram overlap is coarser than
  vectors. Open question: is BM25-mode clustering good enough, or do we require
  embeddings for the `recurring_decision` extractor.
- **Wikilink resolution.** Note titles are not unique. Open question: resolve by
  title-in-project first, then global, then leave unresolved.

## Review checklist

- [ ] Layer 1 edges (`mentions`, `about`, `links`) are the right set, or add/remove.
- [ ] Checkbox tasks as `todo` decisions is desired behavior.
- [ ] Pattern kinds (`tech`, `workflow`, `recurring_decision`, `convention`) cover what
      you want; add or drop kinds.
- [ ] Digest "Ways of working" block on by default, or opt-in.
- [ ] Recency half-life and min-score defaults.
- [ ] MCP `profile` tool name and shape.
