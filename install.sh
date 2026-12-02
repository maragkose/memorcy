#!/usr/bin/env bash
#
# install.sh — set up memorcy on this machine.
#
# Steps: check prerequisites -> install npm deps -> build -> create .env + data dir
#        -> check PostgreSQL 18 + extensions -> memorcy setup (registers MCP with
#        Cursor / Claude Code / Grok, whichever are installed, and starts at login:
#        a launchd agent on macOS, a systemd user service on Linux; asks for each).
#
# Usage:
#   ./install.sh [options]
#
# Options:
#   -y, --yes          Non-interactive: accept defaults for all prompts.
#       --no-mcp       Never register the MCP server.
#       --no-systemd   Never install the login service.
#       --no-build     Skip the TypeScript build (use dev scripts instead).
#   -h, --help         Show this help and exit.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
NODE_MIN_MAJOR=22
DATA_DIR="${HOME}/.local/share/memorcy"
OS="$(uname -s)"

# Homebrew's node@N and postgresql@18 are keg-only: look for them when not on PATH.
if [[ "$OS" == "Darwin" ]]; then
  for _p in /opt/homebrew /usr/local; do
    for _d in "$_p/opt/node@24/bin" "$_p/opt/node@22/bin" "$_p/bin"; do
      [[ -d "$_d" ]] && PATH="$PATH:$_d"
    done
  done
  unset _p _d
  export PATH
fi

# ----- options -----
SETUP_FLAGS=()
DO_BUILD=1

# ----- output helpers -----
if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_INFO=$'\033[36m'; C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'
else
  C_RESET=""; C_INFO=""; C_OK=""; C_WARN=""; C_ERR=""
fi
info()  { printf '%s==>%s %s\n' "$C_INFO" "$C_RESET" "$*"; }
ok()    { printf '%s ok%s  %s\n' "$C_OK" "$C_RESET" "$*"; }
warn()  { printf '%swarn%s %s\n' "$C_WARN" "$C_RESET" "$*" >&2; }
die()   { printf '%serr%s  %s\n' "$C_ERR" "$C_RESET" "$*" >&2; exit 1; }

usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; }

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      -y|--yes)        SETUP_FLAGS+=(--yes) ;;
      --no-mcp)        SETUP_FLAGS+=(--no-mcp) ;;
      --no-systemd)    SETUP_FLAGS+=(--no-service) ;;
      --no-build)      DO_BUILD=0 ;;
      -h|--help)       usage; exit 0 ;;
      *)               die "unknown option: $1 (use --help)" ;;
    esac
    shift
  done
}

check_node() {
  info "Checking Node.js (>= ${NODE_MIN_MAJOR}) and npm"
  command -v node >/dev/null 2>&1 || die "node not found. Install Node.js >= ${NODE_MIN_MAJOR}$([[ "$OS" == Darwin ]] && echo " (brew install node@24)")."
  command -v npm  >/dev/null 2>&1 || die "npm not found. Install npm."
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [[ "$major" -ge "$NODE_MIN_MAJOR" ]] || die "Node $major found; need >= ${NODE_MIN_MAJOR}."
  ok "node $(node -v), npm $(npm -v)"
}

install_deps() {
  info "Installing npm dependencies"
  # CPU-only embedder: skip onnxruntime's CUDA download. The .npmrc key does the same
  # for a plain npm install, but npm plans to stop reading unknown keys.
  ( cd "$SCRIPT_DIR" && ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install )
  ok "dependencies installed"
}

build_project() {
  if [[ "$DO_BUILD" -eq 0 ]]; then
    warn "skipping build (--no-build); use the dev:* scripts to run from source"
    return
  fi
  info "Building TypeScript"
  ( cd "$SCRIPT_DIR" && npm run build )
  ok "build complete (dist/)"
}

setup_env() {
  info "Setting up configuration"
  if [[ ! -f "$SCRIPT_DIR/.env" ]]; then
    cp "$SCRIPT_DIR/.env.example" "$SCRIPT_DIR/.env"
    ok "created .env from .env.example"
  else
    ok ".env already exists (left untouched)"
  fi
  mkdir -p "$DATA_DIR"
  ok "data directory: $DATA_DIR"
}

# Postgres 18 with pgvector and pg_textsearch. run.sh creates the cluster on first start.
check_postgres() {
  local bin="${PG_BIN:-/usr/lib/postgresql/18/bin}" ext=/usr/share/postgresql/18/extension missing=()
  if [[ "$OS" == "Darwin" ]]; then
    local prefix
    for prefix in /opt/homebrew /usr/local; do
      if [[ -x "$prefix/opt/postgresql@18/bin/pg_ctl" ]]; then
        bin="${PG_BIN:-$prefix/opt/postgresql@18/bin}"; ext="$prefix/share/postgresql@18/extension"; break
      fi
    done
  fi
  info "Checking PostgreSQL 18, pgvector, and pg_textsearch"
  [[ -x "$bin/pg_ctl" ]] || missing+=("postgresql-18")
  [[ -f "$ext/vector.control" ]] || missing+=("postgresql-18-pgvector")
  [[ -f "$ext/pg_textsearch.control" ]] || missing+=("postgresql-18-pg-textsearch")
  if [[ ${#missing[@]} -eq 0 ]]; then
    ok "postgres $("$bin/postgres" --version | awk '{print $3}'), pg_textsearch $(sed -nE "s/^default_version = '(.*)'/\1/p" "$ext/pg_textsearch.control")"
  else
    if [[ "$OS" == "Darwin" ]]; then
      cat >&2 <<EOF
${C_WARN}Missing: ${missing[*]}${C_RESET}
  brew install postgresql@18 pgvector
pg_textsearch has no Homebrew formula; build a release tag against postgresql@18:
  git clone --branch v1.6.0 --depth 1 https://github.com/timescale/pg_textsearch.git && cd pg_textsearch
  make PG_CONFIG=${bin}/pg_config && make install PG_CONFIG=${bin}/pg_config
EOF
    else
    cat >&2 <<EOF
${C_WARN}Missing: ${missing[*]}${C_RESET}
pg_textsearch comes from the PostgreSQL apt repository (PGDG). Set it up once, then install:
  sudo apt install -y postgresql-common
  sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
  sudo apt install postgresql-18 postgresql-18-pgvector postgresql-18-pg-textsearch
EOF
    fi
  fi
  # Installing postgresql-18 creates a system cluster on 5432, which graphdb's container needs.
  if command -v pg_lsclusters >/dev/null 2>&1 && pg_lsclusters --no-header 2>/dev/null | awk '$3 == 5432 && $4 == "online"' | grep -q .; then
    warn "a system Postgres cluster is running on port 5432. memorcy does not use it (its own cluster is socket-only)."
    warn "if graphdb needs 5432: sudo pg_dropcluster --stop 18 main  (or: sudo systemctl disable --now postgresql)"
  fi
  [[ ${#missing[@]} -eq 0 ]] || die "memorcy needs the packages above"
}

# A `memorcy` command for a source checkout (the packages install their own). Skipped if one exists.
install_launcher() {
  local bin="${HOME}/.local/bin/memorcy"
  if [[ -e "$bin" ]]; then ok "$bin exists (left untouched)"; return; fi
  mkdir -p "${HOME}/.local/bin"
  printf '#!/usr/bin/env bash\nexec "%s/run.sh" cli "$@"\n' "$SCRIPT_DIR" >"$bin"
  chmod +x "$bin"
  ok "installed $bin (make sure ~/.local/bin is on your PATH)"
}

# Config, the MCP entry, and the login service: the same step a package runs.
run_setup() {
  info "Per-user setup (memorcy setup)"
  "$SCRIPT_DIR/run.sh" cli setup "${SETUP_FLAGS[@]}" || die "memorcy setup failed"
}

print_next_steps() {
  cat <<EOF

${C_OK}Installation complete.${C_RESET}

Next steps (via run.sh — the lifecycle manager):
  cd ${SCRIPT_DIR}
  1. Bootstrap (starts DB, inits schema, backfills the sessions of every supported tool):
       ./run.sh bootstrap
  2. Start the daemon (live capture + enrichment + always-apply digest):
       ./run.sh start daemon      # or: ./run.sh start all
  3. Check status / query:
       ./run.sh status
       npm run dev:cli -- search "your topic"
       npm run dev:cli -- resume --project home-me
  Manage services anytime: ./run.sh start|stop|restart|status|logs
EOF
  cat <<EOF

If you enabled the login service, the database, the daemon, and the web UI start
when you log in. Stop or restart them with: ./run.sh stop|restart
EOF
  cat <<EOF

The daemon writes an always-apply digest for each tool it finds: ~/.cursor/rules/memorcy.mdc
(Cursor), ~/.claude/memorcy.md imported from CLAUDE.md (Claude Code), and a managed block in
~/.grok/AGENTS.md (Grok), so a new chat sees recent history with no MCP required. If you also
registered MCP, restart the tool to expose the memory tools (see doc/ARCHITECTURE.md §8).
EOF
}

main() {
  parse_args "$@"
  info "memorcy installer (dir: $SCRIPT_DIR)"
  check_node
  install_deps
  build_project
  setup_env
  check_postgres
  install_launcher
  run_setup
  print_next_steps
}

main "$@"
