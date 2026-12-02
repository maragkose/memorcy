---
goal: Ship memorcy as a .deb and as a self-contained .run installer for Ubuntu 26.04 amd64
date_created: 2026-10-24
status: 'In progress'
---

# Introduction

![Status: In progress](https://img.shields.io/badge/status-In%20progress-yellow)

Today memorcy runs from a git checkout: `install.sh` builds it in place, `run.sh` starts it, and the systemd user unit and the Cursor MCP entry point into the checkout. This plan adds two install formats built from that checkout by one local script:

- **`.deb`**: installs system-wide under `/usr/lib/memorcy` with `apt`, which pulls in Node and the PostgreSQL 18 packages. Each user then runs `memorcy setup` once.
- **`.run`**: a self-extracting installer that needs no root. It bundles Node and PostgreSQL 18 with pgvector and pg_textsearch, and installs into the user's home.

Both keep data where it is today (`$MEM_DATA_DIR`, default `~/.local/share/memorcy`), run the database as a per-user cluster on a Unix socket, and start through a systemd user service.

## 1. Decisions taken

| Question | Decision |
|----------|----------|
| `.run` contents | Self-contained: Node, PostgreSQL 18, pgvector, pg_textsearch bundled; no root needed |
| Targets | Ubuntu 26.04 amd64 only for now |
| Build | A local script; no CI job yet |
| Local embeddings (`MEM_EMBED=transformers`) | Included in both packages with the model bundled, so semantic search works offline from the first start (section 9, decided 2026-10-27) |
| PDF text (`pdf-parse`) | Included (decided 2026-10-27) |

## 2. What blocks packaging today

The app assumes it lives in a writable git checkout. These are the places that must change before any package works:

| Assumption | Where | Problem once installed |
|------------|-------|------------------------|
| Config is `.env` next to `package.json` | `src/core/config.ts` (`envFilePath`), `run.sh` (`load_env`) | `/usr/lib/memorcy` is root-owned, and the web UI writes settings back to that file |
| `run.sh`, the systemd unit, and `~/.cursor/mcp.json` use the checkout path | `install.sh`, `~/.config/systemd/user/memorcy.service`, `~/.cursor/mcp.json` | Paths differ per install kind and change on upgrade |
| `node` and PostgreSQL come from the system | `run.sh` (`node`, `PG_BIN`), `src/store/pg/maintenance.ts` (`pg_dump` via `PG_BIN`) | The `.run` must use its bundled copies |
| `baseline` reads `test/golden-queries.txt` from the checkout | `src/cli/index.ts` | `test/` is not shipped |
| `install.sh` does setup and build in one script | `install.sh` | Packages are prebuilt; only the per-user setup remains |

## 3. Requirements & Constraints

- **REQ-001**: `sudo apt install ./memorcy_<v>_amd64.deb` installs memorcy and its dependencies on Ubuntu 26.04 once the PGDG repository is configured (pg_textsearch is only in PGDG).
- **REQ-002**: `./memorcy-<v>-linux-x64.run` installs and runs memorcy on a fresh Ubuntu 26.04 amd64 desktop with no root, no Node, and no PostgreSQL installed.
- **REQ-003**: Per-user setup is one command, `memorcy setup`: writes the config if missing, registers the MCP server in `~/.cursor/mcp.json`, installs or enables the user service, and starts it. Each step can be skipped with a flag; `--yes` accepts all.
- **REQ-004**: Config lives in `${XDG_CONFIG_HOME:-~/.config}/memorcy/memorcy.env`, or `$MEM_CONFIG` if set. A git checkout that has a `.env` keeps using it, so development does not change. The web UI writes to whichever file is in use.
- **REQ-005**: Data stays in `$MEM_DATA_DIR` (default `~/.local/share/memorcy`). Installing, upgrading, or removing a package never deletes it; only an explicit `--purge` on the `.run` uninstaller does, after a prompt.
- **REQ-006**: Upgrading either package keeps the data and config, applies schema migrations on the next start (as today), and restarts the user service when the installer can (the `.run` can; the `.deb` prints the command, since a package cannot reach user sessions).
- **REQ-007**: `~/.cursor/mcp.json` points at a path that is stable across upgrades: `/usr/bin/memorcy mcp` for the `.deb`, `~/.local/bin/memorcy mcp` for the `.run`.
- **REQ-008**: The build is one command from a clean checkout: `packaging/build.sh deb|run|all`, output in `out/`. It needs network access only to fetch Node and the PostgreSQL packages for the `.run`, with checksums pinned in the repo.
- **REQ-009**: Packages contain no user data, no `.env`, and no secrets. Third-party licenses for everything bundled ship with the package.
- **CON-001**: Never use port 5432. The per-user cluster stays socket-only on 5442 (`MEM_PG_PORT`). Installing `postgresql-18` creates a system cluster on 5432; the `.deb` leaves it alone and `memorcy setup` warns about it, as `install.sh` does.
- **CON-002**: No Docker, at runtime or in the build.
- **CON-003**: The running checkout install on this machine keeps working throughout; switching it to a package is a separate, optional step (TASK-020).
- **CON-004**: One PostgreSQL major (18) in both packages. A future major bump needs a `pg_upgrade` step and its own plan.

## 4. Package layouts

### `.deb` (`memorcy_<version>_amd64.deb`)

Architecture `amd64`: `onnxruntime-node` (the local embedder) and `sharp` ship native linux-x64 binaries. Everything else is JavaScript.

```text
/usr/bin/memorcy                       wrapper: exec node /usr/lib/memorcy/dist/cli/index.js "$@"
/usr/lib/memorcy/                      dist/, web/dist/, node_modules/ (production only), package.json,
                                       run.sh, share/golden-queries.txt, share/memorcy.env.example,
                                       share/models/ (the bundled embedding model)
/usr/lib/systemd/user/memorcy.service  ExecStart=/usr/lib/memorcy/run.sh start / serve
/usr/share/applications/memorcy.desktop  opens the web UI (xdg-open http://127.0.0.1:7077)
/usr/share/icons/hicolor/{64x64,512x512}/apps/memorcy.png
/usr/share/doc/memorcy/copyright       memorcy MIT + bundled npm licenses
```

`Depends: nodejs (>= 22), postgresql-18, postgresql-18-pgvector, postgresql-18-pg-textsearch`. `postinst` only prints the next step (`memorcy setup`) and, on upgrade, `systemctl --user restart memorcy`. `postrm purge` removes nothing from home directories.

### `.run` (`memorcy-<version>-linux-x64.run`)

A [makeself](https://makeself.io/) archive. Its extraction header is a GPL-2.0 shell script; that covers the header only, not the payload it unpacks. Installs to:

```text
~/.local/opt/memorcy/<version>/        app files as in the .deb, plus:
    node/                              official Node 24 LTS linux-x64 build (nodejs.org)
    pgsql/usr/lib/postgresql/18/       postgres, initdb, pg_ctl, pg_isready, psql, createdb, pg_dump, pg_restore
    pgsql/usr/share/postgresql/18/     share files, vector and pg_textsearch extensions
    pgsql/lib/                         shared libraries not in a default Ubuntu 26.04 install (TASK-012)
~/.local/opt/memorcy/current -> <version>
~/.local/bin/memorcy                   wrapper using current/node
~/.config/systemd/user/memorcy.service ExecStart=%h/.local/opt/memorcy/current/run.sh ...
~/.local/share/applications/memorcy.desktop, ~/.local/share/icons/hicolor/.../memorcy.png
```

PostgreSQL finds its `share` and `lib` directories relative to its binary, so the PGDG files work from any prefix as long as the `usr/lib/postgresql/18` and `usr/share/postgresql/18` layout is kept. `run.sh` prefers `current/node` and `current/pgsql` when present, exports `PG_BIN` (so `backup` finds `pg_dump`), and sets `LD_LIBRARY_PATH` to `pgsql/lib` for the PostgreSQL processes only.

The installer keeps the previous version directory, so a bad upgrade rolls back by pointing `current` back and restarting. Estimated size: about 250 MB installed and 80 to 100 MB as the `.run` (xz) without the embedder, and 100 to 150 MB more installed with it (section 9).

## 5. Implementation Steps

### Phase 1 — Make the app installable (no packaging yet)

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | Config location (REQ-004): `envFilePath()` resolves `$MEM_CONFIG`, then `<app>/.env` if it exists (checkout), then `$XDG_CONFIG_HOME/memorcy/memorcy.env`. `run.sh` uses the same order. The web UI's settings save writes to the resolved file and creates its directory. | ✅ | 2026-10-27 |
| TASK-002 | `run.sh` location-independent: app directory from its own path; prefer `<app>/node/bin/node` and `<app>/pgsql/...` when present, else system `node` and `/usr/lib/postgresql/18/bin`; export `PG_BIN` to the Node processes; `LD_LIBRARY_PATH` for PostgreSQL only. | ✅ | 2026-10-27 |
| TASK-003 | CLI: `memorcy mcp` (runs the MCP server), `memorcy service start\|stop\|restart\|status\|logs` (calls `run.sh`), `memorcy --version` (from `package.json`). `baseline` reads `share/golden-queries.txt` when `test/` is absent. | ✅ | 2026-10-27 |
| TASK-004 | `memorcy setup [--yes] [--no-mcp] [--no-service]` (REQ-003): copy `memorcy.env.example` to the config path if missing; check PostgreSQL (port 5432 warning, missing packages for the `.deb`); register `memorcy mcp` in `~/.cursor/mcp.json` by merging JSON; enable and start the user service (the `.deb` unit, or write one for the `.run`); offer linger for start-at-boot. `install.sh` keeps building the checkout, then calls `memorcy setup` instead of its own MCP and systemd steps. | ✅ | 2026-10-27 |
| TASK-005 | Tests: config resolution order; `setup` against a temp `HOME` (mcp.json merge keeps other servers, unit file written, idempotent on a second run). | ✅ | 2026-10-27 |

Phase 1 notes:

- The Node config parser kept inline comments as values: `MEM_DATA_DIR=   # default: ...` from `.env.example` became the data directory `# default: ...`, while `run.sh` (bash) ignored the comment. A fresh install from `.env.example` was broken by it. The parser now follows bash: a quoted value is taken whole, otherwise ` #` starts a comment.
- The MCP entry runs the CLI's `mcp` command. Packages set `MEMORCY_LAUNCHER` in their wrapper so the entry is the stable path (REQ-007). A checkout gets the absolute Node path and `dist/cli/index.js`.
- `install.sh` drops its `--mcp` and `--systemd` flags: `memorcy setup` asks instead, and `--yes`, `--no-mcp`, and `--no-systemd` still work.

### Phase 2 — `.deb`

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-006 | `packaging/build.sh`: clean `npm ci`, `npm run build`, web build, then stage the app files into `out/stage/app` with production `node_modules` only (`npm ci --omit=dev` in the stage, optional dependencies included). Prune `onnxruntime-node` to `linux/x64` without the CUDA providers, and copy the embedding model into `share/models`. Shared by both formats. | ✅ | 2026-10-27 |
| TASK-007 | `packaging/deb/`: `control` template (version from `package.json`), `postinst`, `postrm`, the systemd unit, the desktop entry, `copyright`. Build with `dpkg-deb --root-owner-group`. Run `lintian` when installed and fix errors. | ✅ | 2026-10-27 |
| TASK-008 | Third-party license collection (REQ-009): generate the license list from `package-lock.json` production entries into `copyright` and the `.run`'s `LICENSES/`. Reuses the allowlist logic of `test/licenses.test.mjs`. | ✅ | 2026-10-27 |

Phase 2 notes:

- `packaging/build.sh [--allow-dirty] deb` builds `out/memorcy_<version>_amd64.deb` (50 MB, about 75 s with a warm model cache). It copies the tracked files only, so local edits outside git never reach a package. `--allow-dirty` skips the clean-tree check for development builds.
- The stage uses `npm prune --omit=dev` on a copy of the built `node_modules` rather than a second `npm ci`, which would download everything again.
- Pruned from the stage: `onnxruntime-web` (92 MB), onnxruntime's other platforms and CUDA/TensorRT providers, sharp's musl build, the MCP SDK examples, and `typescript` (23 MB). surrealdb lists `typescript` as a dependency but never imports it. Dotfiles in `node_modules` are deleted and `onnxruntime_binding.node` is stripped.
- No `postrm`: dpkg already leaves home directories alone, and there is nothing else to clean up.
- `lintian` reports no errors. One override covers `embedded-library` in sharp's prebuilt libvips, which links expat, freetype, lcms2 and libjpeg statically. The remaining warnings are a missing man page, `xdg-open` in the desktop entry (from `xdg-utils`, present on any desktop), and unused CLI scripts in dependencies that are not executable.
- `packaging/licenses.mjs` holds the allowlist. The test imports it, and the build writes `THIRD-PARTY-LICENSES` (every production package plus the model) to `/usr/share/doc/memorcy/`. `copyright` points to it.
- Checked by unpacking the `.deb` into a temp directory: `--version`, the surrealdb import in `migrate`, and an embedding from the bundled model with the network blocked (384 dimensions, no download).

### Phase 3 — Self-contained `.run`

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-009 | `packaging/run/fetch.sh`: download the Node 24 LTS linux-x64 tarball and check its SHA-256 against `packaging/run/checksums.txt`; `apt-get download` the PGDG 26.04 packages `postgresql-18`, `postgresql-client-18`, `libpq5`, `postgresql-18-pgvector`, `postgresql-18-pg-textsearch` at pinned versions, verify checksums, and `dpkg-deb -x` them into `out/stage/pgsql`. Keep only the binaries `run.sh` and `maintenance.ts` call, plus `share/`, extensions, and `lib/`. | ✅ | 2026-10-27 |
| TASK-010 | `packaging/run/install.sh` (runs inside the archive): `--prefix`, `--yes`, `--no-service`, `--no-mcp`, `--uninstall [--purge]`. Checks the OS is Ubuntu 26.04 amd64 (warns otherwise), copies into `<prefix>/<version>`, flips `current`, writes the wrapper, desktop entry and icons, runs `memorcy setup`, and on upgrade restarts the service. | ✅ | 2026-10-27 |
| TASK-011 | Build the archive with `makeself --xz` from the stage plus the installer; name `memorcy-<version>-linux-x64.run`. Add `makeself` to the build prerequisites check. | ✅ | 2026-10-27 |
| TASK-012 | Library closure: list `ldd` results for the bundled PostgreSQL binaries and extensions against a minimal Ubuntu 26.04 root (TASK-014). Bundle into `pgsql/lib` whatever that root lacks (candidates: `libnuma`, `liburing`, `libxxhash`, ICU 78); rely on the system for glibc, OpenSSL, and the rest of the base. | Partly: chosen by package priority, confirm in TASK-014 | 2026-10-27 |

Phase 3 notes:

- `packaging/build.sh run` builds `out/memorcy-<version>-linux-x64.run`: 77 MB, 359 MB installed (Node 122 MB, PostgreSQL 23 MB, the rest as in the `.deb`). About 2 minutes, most of it the xz pass.
- Pinned in `packaging/run/checksums.txt`: Node v24.22.1, PostgreSQL 18.6-1.pgdg26.04+2, pgvector 0.8.7, pg_textsearch 1.5.1, liburing2 2.14-1, libnuma1 2.0.19-1build1. The `.deb` checksums were compared with the signed apt index. Downloads are cached in `out/cache/run`.
- The relocated PostgreSQL reads only its own files: `strace` on `initdb` shows `postgres.bki`, `plpgsql.so`, `libpq` and `liburing` all opened from the bundle, not from `/usr`. Both extensions load.
- Library closure (TASK-012): of the 37 libraries the eight tools and the extensions link, all but five have priority required, important, or standard. `liburing2` (optional) and `libnuma1` (standard, absent from minimal roots) are bundled in `pgsql/lib` with `libpq` (84 KB for the two). ICU 78, `libldap2`, and `libsasl2-2` are optional but pulled in by the desktop (nautilus and others depend on ICU), and ICU would add 38 MB, so they come from the system. `libxslt1.1` is only used by the `xml2` contrib module, which memorcy does not load. The minimal-root check in TASK-014 confirms or corrects this.
- The wrapper runs Node with `--preserve-symlinks-main`, so the CLI sees its app directory as `<prefix>/current`. `memorcy setup` then writes a unit with `current/run.sh`, which stays valid across upgrades. It also exports `PG_BIN` and `PG_LIB` so `memorcy backup` uses the bundled `pg_dump`.
- The installer only stops, restarts, or removes `memorcy.service` when the unit runs its own prefix. A git checkout on the same machine can own that unit, and the first draft would have disabled it on uninstall.
- makeself runs the installer from its extraction directory with umask 077. A relative `--prefix` is resolved against `USER_PWD`, and the installed files are owner-only, which is fine in a home directory. `<prefix>/current/install.sh --uninstall` finds its prefix from its own location.
- Tested in a throwaway `HOME` with `--no-service --no-mcp` and ports 5452 and 7078: install, start, a note indexed and found by a reworded query, `backup`, the web UI and an icon, an upgrade to a repacked 0.1.1 (current flipped, 0.1.0 kept, data intact after restart), uninstall (data kept), and `--purge`. The systemd path was not tested here, because `systemctl --user` would reach the live service. TASK-014 covers it.

### Phase 4 — Verification and docs

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-013 | `packaging/smoke.sh <package>`: install, `memorcy setup --yes`, start, `memorcy backfill` on a small fixture of transcripts, `memorcy search`, fetch the web UI and an icon, `memorcy backup`, upgrade to a rebuilt package with a bumped version, check data survived, uninstall, and check data remains. | ✅ | 2026-10-27 |
| TASK-014 | Clean test machine: a minimal Ubuntu 26.04 root made with `mmdebstrap`, booted with `systemd-nspawn --boot` (packages `mmdebstrap` and `systemd-container`; needs sudo once). Run the smoke test for the `.deb` (with PGDG configured inside) and for the `.run` (as a non-root user with no Node and no PostgreSQL). The old VM is a fallback. | Script ready, not run (needs sudo) | 2026-10-27 |
| TASK-015 | README: "Install from a package" section for both formats; keep "From source" for `install.sh`. Note the 5432 system cluster and how to drop it. | ✅ | 2026-10-27 |
| TASK-016 | Version: bump `package.json` to 0.2.0 for the first packaged release; the build refuses a dirty tree unless `--allow-dirty`. | ✅ | 2026-10-27 |

Phase 4 notes:

- `packaging/smoke.sh [--sandbox] <package> [<upgrade-package>]` installs, checks that every bundled binary of a `.run` finds its libraries (`ldd`, the TASK-012 check), backfills a one-session transcript fixture, searches for it by id (vector search returns its nearest rows for any query, so a non-empty result proves nothing), fetches the web UI and an icon, runs `backup`, upgrades, searches again, uninstalls, and checks the data is still there. It refuses to run where memorcy already runs.
- `--sandbox` (`.run` only) uses a temporary `HOME`, no service, no MCP entry, and ports 5452 and 7078. It passes on this machine next to the live install, including an upgrade to a repacked 0.1.1.
- `packaging/cleanroom.sh` (run with sudo) builds a minimal `resolute` root with `mmdebstrap` once, cached in `out/cache/cleanroom/root`, and runs `smoke.sh` as the user `tester` in a throwaway `systemd-nspawn --boot --ephemeral` copy, through `machinectl shell` so there is a real user session for systemd. The root has the PGDG source, `curl` and `xz-utils` for the test and makeself, and ICU, LDAP and SASL, the optional libraries the `.run` expects from a desktop. It gets the host's CA certificates (only files whose basic constraints say `CA:TRUE`) so a TLS-inspecting proxy works inside.
- `run.sh` checks the web UI with Node's `fetch` instead of `curl`. `curl` has priority optional and no Ubuntu desktop metapackage depends on it, so the `.run` cannot count on it. The `.deb` drops `curl` from Depends.

### Phase 5 — Optional: move this machine to a package

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-020 | Only if wanted: install the `.deb`, move `.env` to `~/.config/memorcy/memorcy.env`, re-run `memorcy setup` so the unit and `mcp.json` point at the package, and keep the checkout for development. The data directory is reused as is. | | |

## 6. Alternatives

- **ALT-001**: `fpm` to build both formats. One tool, but a Ruby dependency for two small builds that `dpkg-deb` and `makeself` cover.
- **ALT-002**: A single-file binary (Node SEA or `pkg`) instead of a bundled Node directory. Smaller to ship, but `pg`, the web assets, and the SQL migrations need extra handling, and debugging gets harder. Revisit if size matters.
- **ALT-003**: `.run` that requires system PostgreSQL (thin). Rejected: the point of the `.run` is no root.
- **ALT-004**: Snap or Flatpak. Confinement fights the home-directory scanning memorcy does, and Flatpak cannot run a user service cleanly.
- **ALT-005**: Bundle PostgreSQL in the `.deb` too. Duplicates what apt provides and misses PGDG security updates.

## 7. Dependencies

- **DEP-001**: Build machine: Ubuntu 26.04, Node ≥ 22, `dpkg-dev`, `makeself`, PGDG apt source (for `apt-get download`), optionally `lintian`.
- **DEP-002**: Node 24 LTS official binaries (MIT; bundled npm and its dependencies under their own permissive licenses).
- **DEP-003**: PGDG packages for Ubuntu 26.04: `postgresql-18`, `postgresql-client-18`, `libpq5`, `postgresql-18-pgvector`, `postgresql-18-pg-textsearch` (PostgreSQL License); ICU if bundled (Unicode License).
- **DEP-004**: Test machine: `mmdebstrap`, `systemd-container`.

## 8. Files

- **FILE-001**: `src/core/config.ts` (config path), `src/cli/index.ts` (`mcp`, `service`, `setup`, `--version`), new `src/ops/setup.ts`.
- **FILE-002**: `run.sh` (bundled Node/PostgreSQL, config path), `install.sh` (delegates to `memorcy setup`).
- **FILE-003**: `packaging/build.sh`, `packaging/deb/*`, `packaging/run/{fetch.sh,install.sh,checksums.txt}`, `packaging/smoke.sh`, `packaging/memorcy.desktop`, `packaging/memorcy.service.in`.
- **FILE-004**: `README.md`, `.gitignore` (`out/`).

## 9. Local embeddings: included

Decided 2026-10-25 to leave them out, then reversed on 2026-10-27 once semantic search shipped with `MEM_EMBED=transformers` on by default (`plan/feature-semantic-search-v1.md`). Without them a packaged install would silently search by keywords only.

- Both packages install optional dependencies: `@huggingface/transformers` (with `onnxruntime-node` and `sharp`) and `pdf-parse`.
- `onnxruntime-node` is pruned to its linux-x64 binaries without the CUDA providers (about 45 MB, from 536 MB).
- The model (`Xenova/bge-small-en-v1.5`, q8, 34 MB) ships in `share/models`, so the first start embeds offline. Hugging Face may be unreachable behind a proxy.
- `sharp` brings libvips (LGPL-3.0-or-later, dynamically linked). `test/licenses.test.mjs` already allows it, and its license ships with the others (TASK-008).
- Estimated growth: 100 to 150 MB installed per package.

## 10. Testing

- **TEST-001**: Unit tests for config resolution and `setup` (TASK-005) run in `npm test`.
- **TEST-002**: `packaging/smoke.sh` for each format on the clean 26.04 machine (TASK-013/014), including upgrade and uninstall.
- **TEST-003**: The `.run` on a machine that also has the system PostgreSQL cluster on 5432: memorcy's cluster starts on its socket and does not touch 5432.
- **TEST-004**: `lintian` clean of errors on the `.deb`.

## 11. Risks & Assumptions

- **RISK-001**: Bundled PostgreSQL libraries drift from the system's (OpenSSL, glibc). Mitigation: Ubuntu 26.04 only, closure checked against a minimal root (TASK-012); rebuild the `.run` on PGDG minor releases.
- **RISK-002**: PGDG removes the pinned package versions from its pool, breaking `fetch.sh`. Mitigation: cache downloads under `out/cache` and keep the last good set.
- **RISK-003**: Both formats installed for one user: `~/.local/bin/memorcy` shadows `/usr/bin/memorcy` and the user unit in `~/.config` overrides the packaged one. Both use the same config and data, so it works, but `memorcy setup` warns when it sees the other kind.
- **RISK-004**: Users who installed from the checkout have `.env` in the repo. Kept working by REQ-004; TASK-020 moves it only on request.
- **ASSUMPTION-001**: Users of the `.deb` can add the PGDG repository; the README gives the two commands.
