#!/usr/bin/env bash
#
# run.sh — lifecycle manager for memorcy (database + daemon). The database is a
# user-owned PostgreSQL 18 cluster in $MEM_DATA_DIR/pg that listens on a Unix
# socket only.
#
# install.sh sets the machine up once; run.sh starts/stops the long-running
# processes and bootstraps your data.
#
# Usage:
#   ./run.sh start [db|daemon|serve|all]  Start services (default: all = db+daemon)
#   ./run.sh stop  [db|daemon|serve|all]  Stop services (default: all)
#   ./run.sh restart [db|daemon|serve|all] Stop then start
#   ./run.sh serve                   Start the web UI / API server (background)
#   ./run.sh cli <cmd> [args...]     Run a CLI command (search, notes, files, pin, doctor, …)
#   ./run.sh status                  Show what's running
#   ./run.sh logs [db|daemon|serve]  Tail a service log (Ctrl-C to exit)
#   ./run.sh bootstrap               init schema + backfill sessions of every supported tool
#   ./run.sh -h | --help             Show this help

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
# Resolved in main() after .env is loaded so MEM_DATA_DIR can be set there.
DATA_DIR=""; LOG_DIR=""; RUN_DIR=""; PG_DATA=""; PG_RUN=""
resolve_paths() {
  DATA_DIR="${MEM_DATA_DIR:-${HOME}/.local/share/memorcy}"
  LOG_DIR="${DATA_DIR}/logs"
  RUN_DIR="${DATA_DIR}/run"
  PG_DATA="${DATA_DIR}/pg/data"
  PG_RUN="${DATA_DIR}/pg/run"
  # A data dir on an external volume must not be created on the boot disk when the volume is not mounted.
  if [[ "$DATA_DIR" == /Volumes/* ]]; then
    local vol="/Volumes/$(echo "${DATA_DIR#/Volumes/}" | cut -d/ -f1)"
    [[ -d "$vol" ]] || die "$vol is not mounted; memorcy keeps its data in $DATA_DIR. Mount it and retry."
  fi
}

# ----- output helpers -----
if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_INFO=$'\033[36m'; C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'
else
  C_RESET=""; C_INFO=""; C_OK=""; C_WARN=""; C_ERR=""
fi
info() { printf '%s==>%s %s\n' "$C_INFO" "$C_RESET" "$*"; }
ok()   { printf '%s ok%s  %s\n' "$C_OK" "$C_RESET" "$*"; }
warn() { printf '%swarn%s %s\n' "$C_WARN" "$C_RESET" "$*" >&2; }
die()  { printf '%serr%s  %s\n' "$C_ERR" "$C_RESET" "$*" >&2; exit 1; }

usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; }

# The config file, in the order src/core/config.ts uses: $MEM_CONFIG, a checkout's
# .env, then the user's config dir.
config_file() {
  if [[ -n "${MEM_CONFIG:-}" ]]; then echo "$MEM_CONFIG"
  elif [[ -f "$SCRIPT_DIR/.env" ]]; then echo "$SCRIPT_DIR/.env"
  else echo "${XDG_CONFIG_HOME:-$HOME/.config}/memorcy/memorcy.env"; fi
}

# Load the config if present. Variables already exported win, as in the Node processes.
load_env() {
  local envf line key i
  local -a keep_k=() keep_v=()
  envf="$(config_file)"
  [[ -f "$envf" ]] || return 0
  # Remember the variables the caller already set, so they win over the file.
  # (Portable to macOS's bash 3.2: no `declare -g`, no `source <(...)`.)
  while IFS= read -r line; do
    key="${line%%=*}"; key="${key//[[:space:]]/}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [[ -n "${!key+x}" ]]; then keep_k+=("$key"); keep_v+=("${!key}"); fi
  done < <(grep -vE '^[[:space:]]*(#|$)' "$envf")
  set -a
  # shellcheck disable=SC1090
  eval "$(grep -vE '^[[:space:]]*(#|$)' "$envf")"
  set +a
  if [[ ${#keep_k[@]} -gt 0 ]]; then
    for i in "${!keep_k[@]}"; do export "${keep_k[$i]}=${keep_v[$i]}"; done
  fi
}

# Config with defaults (after load_env).
SERVE_HOST=""; SERVE_PORT=""; PG_PORT=""; PG_BIN=""; NODE=""
resolve_config() {
  # Never 5432: Ubuntu's system cluster and graphdb's container use it.
  PG_PORT="${MEM_PG_PORT:-5442}"
  # The .run package bundles Node and PostgreSQL next to this script. PG_BIN and
  # PG_LIB are exported so backup's pg_dump finds the same copy.
  local bundled="$SCRIPT_DIR/pgsql/usr/lib/postgresql/18/bin"
  if [[ -z "${PG_BIN:-}" && -x "$bundled/pg_ctl" ]]; then
    PG_BIN="$bundled"
    export PG_LIB="$SCRIPT_DIR/pgsql/lib"
  fi
  if [[ -z "${PG_BIN:-}" && "$(uname -s)" == "Darwin" ]]; then
    # Homebrew's postgresql@18 is keg-only, so it is not on PATH.
    local prefix
    for prefix in /opt/homebrew /usr/local; do
      [[ -x "$prefix/opt/postgresql@18/bin/pg_ctl" ]] && { PG_BIN="$prefix/opt/postgresql@18/bin"; break; }
    done
  fi
  PG_BIN="${PG_BIN:-/usr/lib/postgresql/18/bin}"
  export PG_BIN
  NODE="$(command -v node || true)"
  if [[ -z "$NODE" && "$(uname -s)" == "Darwin" ]]; then
    local cand
    for cand in /opt/homebrew/opt/node@24/bin/node /opt/homebrew/opt/node@22/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
      [[ -x "$cand" ]] && { NODE="$cand"; break; }
    done
  fi
  NODE="${NODE:-node}"
  [[ -x "$SCRIPT_DIR/node/bin/node" ]] && NODE="$SCRIPT_DIR/node/bin/node"
  SERVE_HOST="${MEM_SERVE_HOST:-127.0.0.1}"
  SERVE_PORT="${MEM_SERVE_PORT:-7077}"
}

# Pick built output if available, else run from source via node.
cli()    { _node_run cli "$@"; }
_node_run() {
  local kind="$1"; shift || true
  if [[ -f "$SCRIPT_DIR/dist/${kind}/index.js" ]]; then
    ( cd "$SCRIPT_DIR" && "$NODE" "dist/${kind}/index.js" "$@" )
  else
    ( cd "$SCRIPT_DIR" && "$NODE" --experimental-transform-types "src/${kind}/index.ts" "$@" )
  fi
}
daemon_cmd() {
  if [[ -f "$SCRIPT_DIR/dist/daemon/index.js" ]]; then
    echo "$NODE $SCRIPT_DIR/dist/daemon/index.js"
  else
    echo "$NODE --experimental-transform-types $SCRIPT_DIR/src/daemon/index.ts"
  fi
}
serve_cmd() {
  if [[ -f "$SCRIPT_DIR/dist/serve/server.js" ]]; then
    echo "$NODE $SCRIPT_DIR/dist/serve/server.js"
  else
    echo "$NODE --experimental-transform-types $SCRIPT_DIR/src/serve/server.ts"
  fi
}

# PostgreSQL tools, with the bundled libraries on the path when there are any.
pg() {
  local tool="$1"; shift
  if [[ -n "${PG_LIB:-}" ]]; then
    LD_LIBRARY_PATH="$PG_LIB${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$PG_BIN/$tool" "$@"
  else
    "$PG_BIN/$tool" "$@"
  fi
}

pid_of() { local f="$RUN_DIR/$1.pid"; [[ -f "$f" ]] && kill -0 "$(cat "$f")" 2>/dev/null && cat "$f"; }
db_healthy() { pg pg_isready -q -h "$PG_RUN" -p "$PG_PORT" >/dev/null 2>&1; }
serve_healthy() {
  # Nothing can connect to 0.0.0.0 / :: as a destination; probe loopback instead.
  # Node rather than curl, which a fresh Ubuntu desktop may not have.
  local host="$SERVE_HOST"
  [[ "$host" == "0.0.0.0" || "$host" == "::" ]] && host="127.0.0.1"
  "$NODE" -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' \
    "http://${host}:${SERVE_PORT}/api/stats" >/dev/null 2>&1
}

# Rewritten on every start so .env changes apply; postgresql.conf includes it once.
write_pg_conf() {
  cat > "$PG_DATA/memorcy.conf" <<EOF
# Managed by run.sh; edit .env (MEM_PG_*) instead.
listen_addresses = ''
unix_socket_directories = '$PG_RUN'
port = $PG_PORT
shared_preload_libraries = 'pg_textsearch'
shared_buffers = '${MEM_PG_SHARED_BUFFERS:-128MB}'
work_mem = '${MEM_PG_WORK_MEM:-8MB}'
maintenance_work_mem = '${MEM_PG_MAINTENANCE_WORK_MEM:-256MB}'
max_connections = ${MEM_PG_MAX_CONNECTIONS:-20}
EOF
  grep -q "^include = 'memorcy.conf'" "$PG_DATA/postgresql.conf" \
    || printf "\ninclude = 'memorcy.conf'\n" >> "$PG_DATA/postgresql.conf"
}

start_db() {
  [[ -x "$PG_BIN/pg_ctl" ]] || die "PostgreSQL 18 not found in $PG_BIN. Run ./install.sh for the packages to install."
  if db_healthy; then ok "Postgres already running (socket $PG_RUN, port $PG_PORT)"; return; fi
  mkdir -p "$PG_RUN"
  chmod 700 "$PG_RUN"
  if [[ ! -f "$PG_DATA/PG_VERSION" ]]; then
    info "Creating the Postgres cluster in $PG_DATA"
    mkdir -p "$PG_DATA"
    pg initdb -D "$PG_DATA" --auth-local=peer --auth-host=reject -E UTF8 --locale=C.UTF-8 \
      >"$LOG_DIR/initdb.log" 2>&1 || die "initdb failed; see $LOG_DIR/initdb.log"
  fi
  write_pg_conf
  info "Starting Postgres (socket $PG_RUN, port $PG_PORT)"
  pg pg_ctl -D "$PG_DATA" -l "$LOG_DIR/postgres.log" -w -t 30 start >/dev/null \
    || die "Postgres failed to start; see $LOG_DIR/postgres.log"
  if ! pg psql -h "$PG_RUN" -p "$PG_PORT" -d postgres -XAtqc "SELECT 1 FROM pg_database WHERE datname = 'memorcy'" | grep -q 1; then
    pg createdb -h "$PG_RUN" -p "$PG_PORT" memorcy || die "createdb memorcy failed"
  fi
  ok "Postgres up (socket $PG_RUN, port $PG_PORT)"
}

stop_db() {
  if ! db_healthy; then ok "Postgres not running"; return; fi
  info "Stopping Postgres"
  pg pg_ctl -D "$PG_DATA" -m fast -w stop >/dev/null && ok "Postgres stopped"
}

# Apply pending migrations in the foreground. A long one would otherwise run
# inside the daemon or serve and outlast their health checks.
migrate_db() {
  info "Applying pending schema migrations"
  cli init >/dev/null || die "schema migration failed; see the output above"
}

start_daemon() {
  if [[ -n "$(pid_of daemon)" ]]; then ok "daemon already running (pid $(pid_of daemon))"; return; fi
  db_healthy || die "Postgres is not running; start it first (./run.sh start db)"
  migrate_db
  info "Starting daemon (live capture + enrichment + mdc export)"
  # Detach all std fds so the daemon never keeps a parent pipe/tty open
  # (otherwise `run.sh start daemon | ...` would hang). `exec` keeps $! == node.
  nohup bash -c "cd '$SCRIPT_DIR' && exec $(daemon_cmd)" \
    </dev/null >"$LOG_DIR/daemon.log" 2>&1 &
  echo $! >"$RUN_DIR/daemon.pid"
  sleep 1
  [[ -n "$(pid_of daemon)" ]] && ok "daemon up (pid $(pid_of daemon))" || die "daemon failed to start; see $LOG_DIR/daemon.log"
}

start_serve() {
  if [[ -n "$(pid_of serve)" ]]; then ok "serve already running (pid $(pid_of serve))"; return; fi
  db_healthy || die "Postgres is not running; start it first (./run.sh start db)"
  migrate_db
  [[ -f "$SCRIPT_DIR/web/dist/index.html" ]] || warn "web UI not built yet; API works but the page 404s. Build it: (cd web && npm install && npm run build)"
  info "Starting web UI / API server"
  nohup bash -c "cd '$SCRIPT_DIR' && exec $(serve_cmd)" \
    </dev/null >"$LOG_DIR/serve.log" 2>&1 &
  echo $! >"$RUN_DIR/serve.pid"
  for _ in $(seq 1 20); do serve_healthy && break; sleep 0.5; done
  serve_healthy && ok "serve up -> http://${SERVE_HOST}:${SERVE_PORT}" || die "serve failed to start; see $LOG_DIR/serve.log"
}

stop_one() {
  local name="$1" pid; pid="$(pid_of "$name" || true)"
  if [[ -z "$pid" ]]; then ok "$name not running"; rm -f "$RUN_DIR/$name.pid"; return; fi
  info "Stopping $name (pid $pid)"
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
  rm -f "$RUN_DIR/$name.pid"
  ok "$name stopped"
}

cmd_start() {
  case "${1:-all}" in
    db)     start_db ;;
    daemon) start_daemon ;;
    serve)  start_serve ;;
    all)    start_db; start_daemon ;;
    *)      die "unknown target: ${1} (db|daemon|serve|all)" ;;
  esac
}
cmd_stop() {
  case "${1:-all}" in
    db)     stop_db ;;
    daemon) stop_one daemon ;;
    serve)  stop_one serve ;;
    all)    stop_one serve; stop_one daemon; stop_db ;;
    *)      die "unknown target: ${1} (db|daemon|serve|all)" ;;
  esac
}

cmd_status() {
  printf 'Postgres  : '
  if db_healthy; then printf '%srunning%s (socket %s, port %s)\n' "$C_OK" "$C_RESET" "$PG_RUN" "$PG_PORT"
  else printf '%sstopped%s\n' "$C_WARN" "$C_RESET"; fi
  printf 'daemon    : '
  if [[ -n "$(pid_of daemon)" ]]; then printf '%srunning%s (pid %s)\n' "$C_OK" "$C_RESET" "$(pid_of daemon)"
  else printf '%sstopped%s\n' "$C_WARN" "$C_RESET"; fi
  printf 'serve     : '
  if [[ -n "$(pid_of serve)" ]]; then printf '%srunning%s (pid %s) -> http://%s:%s\n' "$C_OK" "$C_RESET" "$(pid_of serve)" "$SERVE_HOST" "$SERVE_PORT"
  else printf '%sstopped%s\n' "$C_WARN" "$C_RESET"; fi
  if db_healthy; then info "session adapters"; cli adapters || true; info "node counts"; cli stats || true; fi
}

cmd_logs() {
  local svc="${1:-daemon}" f
  case "$svc" in db) f="$LOG_DIR/postgres.log" ;; daemon) f="$LOG_DIR/daemon.log" ;; serve) f="$LOG_DIR/serve.log" ;; *) die "unknown log: $svc (db|daemon|serve)";; esac
  [[ -f "$f" ]] || die "no log yet: $f"
  tail -f "$f"
}

cmd_bootstrap() {
  start_db
  info "Initializing schema"
  cli init
  # An adapter whose tool is not installed finds no sessions and finishes at once.
  local tool
  for tool in cursor claude grok copilot vscode-copilot; do
    info "Backfilling $tool sessions (this can take a few minutes)"
    cli backfill --tool "$tool" || warn "backfill of $tool failed; the daemon retries on its next pass"
  done
  ok "bootstrap complete"
}

main() {
  load_env
  resolve_paths
  mkdir -p "$LOG_DIR" "$RUN_DIR"
  resolve_config
  local cmd="${1:-}"; shift || true
  case "$cmd" in
    start)     cmd_start "${1:-all}" ;;
    stop)      cmd_stop "${1:-all}" ;;
    restart)   cmd_stop "${1:-all}"; cmd_start "${1:-all}" ;;
    serve)     start_serve ;;
    cli)       cli "$@" ;;
    status)    cmd_status ;;
    logs)      cmd_logs "${1:-daemon}" ;;
    bootstrap) cmd_bootstrap ;;
    -h|--help|"") usage ;;
    *)         die "unknown command: $cmd (use --help)" ;;
  esac
}

main "$@"
