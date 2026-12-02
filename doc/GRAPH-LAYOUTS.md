# Graph layout modes — design decisions

_Added 2026-07-24. Context: the graph view was a single force-directed layout that
looked like a hairball and fragmented one git repo into several path-variant nodes.
We added a **layout menu** with four selectable modes, keeping the original intact._

Decisions below were taken autonomously (per request "go with the recommended best
technically-one"); each notes the tradeoff so it can be revisited.

## Modes

| Mode | What it shows | Layout engine |
|------|---------------|---------------|
| **Original** | sessions + files + project **slug** nodes (unchanged) | force sim |
| **Repos (clusters)** | slug nodes collapsed to one **canonical repo** hub each; sessions + files kept | force sim |
| **Hub & spoke** | repos pinned on a ring, sessions orbiting each, files as leaves | deterministic (pinned) |
| **Constellation** | repos only; an edge = two repos touched common files (width = overlap) | deterministic (pinned) |

Implementation: `web/src/lib/repos.ts` (canonicalization + builders),
`web/src/components/GraphView.tsx` (menu + rendering).

## D1 — Derive layouts client-side, not in the API

**Decision:** all reshaping happens in the browser from the existing `/api/graph`
payload. The server and the `Original` mode are byte-for-byte unchanged.

**Why:** lowest risk (original stays identical), no API/version churn, instant
iteration, and the payload is already small after the server-side degree filter.

**Tradeoff:** canonicalization logic lives in the UI, so other API consumers don't
get it. If a second consumer needs canonical repos, promote `canonicalRepo` into
`src/serve/data.ts` and emit a `repo` field per session.

## D2 — Repo canonicalization heuristic

Project slugs are path-derived (`home-me-ai-ai-toolbox` = `/home/me/ai/ai-toolbox`).
Because `/` → `-`, the original path is **not recoverable** unambiguously.

**Decision:** `canonicalRepo(slug)`:
1. strip the `home-me-` user-root prefix (empty ⇒ `home`);
2. if the remainder equals / ends with a **known repo** (`KNOWN_REPOS`), use it;
3. else strip a single leading **location** token (`ai`, `scm`, `demo`,
   `experimental`) — unless that would leave a bare number (e.g. `demo-26518`);
4. otherwise use the remainder as-is.

**Why:** a pure algorithm can't resolve the `ai-toolbox` (repo) vs `ai/` (location)
collision. The tiny `KNOWN_REPOS` list pins the genuine collisions; the location
rule handles the rest. This merges the real duplicates we observed:
`ai-toolbox` / `ai-ai-toolbox` / `scm-ai-toolbox` → **ai-toolbox**;
`kvstore` / `demo-kvstore` / `experimental-kvstore` → **kvstore**;
`acme-db` / `ai-acme-db` / `scm-acme-db` → **acme-db**.

**Tradeoffs / known imperfections:**
- `home-me-ai` (the `/home/me/ai` container used as a workspace) stays a
  distinct repo `ai`; it is not merged into any child repo.
- `home-me-toolbox` stays `toolbox` (treated as a different dir than `ai-toolbox`).
- Adding a new colliding repo means appending one string to `KNOWN_REPOS`.
- The correct long-term fix is to record the real git repo at ingest time and key
  the graph on that, retiring this heuristic (see D1 tradeoff).

## D3 — Pinned deterministic layouts for Hub & Constellation

**Decision:** Hub and Constellation compute node positions analytically and pin them
via `fx/fy/fz` (force sim disabled: `cooldownTicks=0`). Repos/Original keep the sim.

**Why:** the symmetry that makes these views useful (even ring, clean spokes/chords)
only exists if positions are deterministic. A force sim would wobble them into
another hairball and waste CPU.

**Tradeoff:** pinned layouts are planar (`z = 0`), so in 3D they render as a flat
disc rather than a volume. Acceptable — their value is the 2D symmetry; 3D is mainly
for the force layouts.

### Hub sizing
Ring radius `R` is derived from the largest repo's orbit so neighbouring repos'
session-orbits never collide: `R = max(320, maxOrbit / sin(π/N) · 1.12)`. Repos are
placed in **balanced** order (largest items opposite each other) to avoid the
"crescent" clustering seen in the first mock.

## D4 — Constellation edge = shared-file overlap

**Decision:** collapse sessions/files entirely; connect two repos when they touched
at least one common file, with edge width ∝ number of shared files.

**Why:** answers "which repos are actually related?" at a glance — the densely-linked
core (`acme-db` / `kvstore` / `ai`) pops out immediately.

**Tradeoff:** a mega-hub file touched by many repos inflates overlaps. The server
already drops leaf files (`minFileDegree=2`) and supports a `maxFileDegree` cap if a
single shared file (e.g. a global `SKILL.md`) ever dominates — not applied yet.

## Reversibility

Everything is additive: delete the menu + `repos.ts` and set the graph back to
`buildOriginal` to fully revert. No data migration, no API change.
