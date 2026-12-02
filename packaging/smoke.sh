#!/usr/bin/env bash
#
# smoke.sh — install a memorcy package, use it, upgrade it, and remove it.
#
# Usage:
#   packaging/smoke.sh [--sandbox] <package> [<upgrade-package>]
#
# <package> is a .deb or a .run. With <upgrade-package> (the same format, a higher
# version) it also checks that an upgrade keeps the data.
#
# Meant for a clean machine (TASK-014): it refuses to run where memorcy already
# runs. The .deb steps use sudo.
#
# --sandbox (.run only) runs in a temporary HOME with no systemd service, no MCP
# entry, and ports 5452 and 7078, so it is safe next to a live memorcy.
#
set -euo pipefail

readonly PHRASE="zebracorn ledger reconciliation"
readonly FIXTURE_ID="5a0e0000-0000-4000-8000-000000000001"
SANDBOX=false
KIND=""
WORK=""
PORT=7077
FAILED=0

info() { printf '==> %s\n' "$*"; }
pass() { printf ' ok  %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; FAILED=$((FAILED + 1)); }
die()  { printf 'err  %s\n' "$*" >&2; exit 1; }
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; exit "${1:-0}"; }

app_dir() { if [[ "$KIND" == deb ]]; then echo /usr/lib/memorcy; else echo "$HOME/.local/opt/memorcy/current"; fi; }
mem() { if [[ "$KIND" == deb ]]; then memorcy "$@"; else "$HOME/.local/bin/memorcy" "$@"; fi; }
data_dir() { echo "$HOME/.local/share/memorcy"; }

guard() {
  if systemctl --user cat memorcy.service >/dev/null 2>&1 || curl -sf -m 2 "http://127.0.0.1:$PORT/api/stats" >/dev/null \
    || [[ -e "$(data_dir)" ]]; then
    die "memorcy already runs or has data here. Use a clean machine, or --sandbox for a .run"
  fi
}

enter_sandbox() {
  local name
  for name in $(compgen -e); do [[ "$name" == MEM_* || "$name" == XDG_* ]] && unset "$name"; done
  unset DBUS_SESSION_BUS_ADDRESS
  export HOME="$WORK/home"
  mkdir -p "$HOME/.config/memorcy"
  PORT=7078
  printf 'MEM_PG_PORT=5452\nMEM_SERVE_PORT=%s\n' "$PORT" >"$HOME/.config/memorcy/memorcy.env"
}

install_pkg() {
  local pkg="$1"
  info "Installing $(basename "$pkg")"
  if [[ "$KIND" == deb ]]; then
    sudo apt-get install -y -q "$pkg" >/dev/null
    mem setup --yes
  elif "$SANDBOX"; then
    "$pkg" -- --yes --no-service --no-mcp >/dev/null
  else
    "$pkg" -- --yes >/dev/null
  fi
}

# Without a service (sandbox), start the processes the unit would start.
start() {
  if "$SANDBOX"; then
    "$(app_dir)/run.sh" restart >/dev/null && "$(app_dir)/run.sh" restart serve >/dev/null
  elif [[ -n "${1:-}" ]]; then
    systemctl --user restart memorcy.service
  fi
  local i
  for i in $(seq 1 60); do
    curl -sf -m 2 "http://127.0.0.1:$PORT/api/stats" >/dev/null && { pass "web API answers on port $PORT"; return; }
    sleep 2
  done
  fail "web API did not answer on port $PORT within 120 s"
}

# The .run relies on the system for some libraries (TASK-012). apt resolves the .deb's.
check_libraries() {
  [[ "$KIND" == run ]] || return 0
  local app missing f
  app="$(app_dir)"
  missing="$(for f in "$app"/pgsql/usr/lib/postgresql/18/bin/* "$app"/pgsql/usr/lib/postgresql/18/lib/{plpgsql,vector,pg_textsearch}.so \
    "$app"/node/bin/node "$app"/node_modules/onnxruntime-node/bin/napi-v3/linux/x64/onnxruntime_binding.node \
    "$app"/node_modules/@img/sharp-linux-x64/lib/sharp-linux-x64.node; do
    LD_LIBRARY_PATH="$app/pgsql/lib" ldd "$f" 2>/dev/null | awk -v f="${f##*/}" '/not found/ {print f ": " $1}'
  done | sort -u)"
  if [[ -z "$missing" ]]; then pass "every bundled binary finds its libraries"; else fail "missing libraries:"; sed 's/^/     /' <<<"$missing" >&2; fi
}

write_fixture() {
  local file="$HOME/.cursor/projects/home-smoke-repo/agent-transcripts/$FIXTURE_ID/$FIXTURE_ID.jsonl"
  mkdir -p "$(dirname "$file")"
  printf '%s\n' \
    "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"<user_query>Plan the $PHRASE job for the smoke test</user_query>\"}]}}" \
    '{"role":"assistant","message":{"content":[{"type":"text","text":"Planning it."},{"type":"tool_use","name":"Shell","input":{"command":"echo smoke"}}]}}' \
    >"$file"
}

check_search() {
  # Vector search returns its nearest rows for any query, so look for the fixture's id.
  if mem search "$PHRASE" 2>/dev/null | grep -q "$FIXTURE_ID"; then pass "search finds the fixture session ($1)"; else fail "search does not find the fixture session ($1)"; fi
}

check_use() {
  local code path
  write_fixture
  mem backfill >/dev/null 2>&1 && pass "backfill" || fail "backfill"
  check_search "after backfill"
  for path in / /icon-64.png; do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT$path")"
    [[ "$code" == 200 ]] && pass "GET $path" || fail "GET $path returned $code"
  done
  mem backup --out "$WORK/backup.dump" >/dev/null 2>&1 && [[ -s "$WORK/backup.dump" ]] && pass "backup" || fail "backup"
}

check_upgrade() {
  local pkg="$1" before after
  before="$(mem --version)"
  install_pkg "$pkg"
  start restart
  after="$(mem --version)"
  [[ "$after" != "$before" ]] && pass "upgraded $before to $after" || fail "version still $before after the upgrade"
  check_search "after the upgrade"
}

uninstall() {
  info "Removing memorcy"
  if [[ "$KIND" == deb ]]; then
    systemctl --user disable --now memorcy.service >/dev/null 2>&1 || true
    /usr/lib/memorcy/run.sh stop >/dev/null 2>&1 || true
    sudo apt-get remove -y -q memorcy >/dev/null
    [[ ! -e /usr/lib/memorcy ]] && pass "package removed" || fail "/usr/lib/memorcy is still there"
  else
    "$(app_dir)/install.sh" --uninstall >/dev/null
    [[ ! -e "$HOME/.local/bin/memorcy" ]] && pass "package removed" || fail "~/.local/bin/memorcy is still there"
  fi
  [[ -f "$(data_dir)/pg/data/PG_VERSION" ]] && pass "data kept in $(data_dir)" || fail "data is gone from $(data_dir)"
}

cleanup() {
  [[ -n "$WORK" ]] || return 0
  # A failed run can leave the sandbox's processes up.
  if "$SANDBOX" && [[ -x "$HOME/.local/opt/memorcy/current/run.sh" ]]; then
    "$HOME/.local/opt/memorcy/current/run.sh" stop >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}

main() {
  local -a pkgs=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --sandbox) SANDBOX=true ;;
      -h|--help) usage ;;
      -*)        usage 1 ;;
      *)         pkgs+=("$(realpath "$1")") ;;
    esac
    shift
  done
  [[ ${#pkgs[@]} -ge 1 && ${#pkgs[@]} -le 2 ]] || usage 1
  case "${pkgs[0]}" in
    *.deb) KIND=deb ;;
    *.run) KIND=run ;;
    *)     die "not a .deb or .run: ${pkgs[0]}" ;;
  esac
  "$SANDBOX" && [[ "$KIND" == deb ]] && die "--sandbox only works with a .run"

  WORK="$(mktemp -d)"
  trap cleanup EXIT
  if "$SANDBOX"; then enter_sandbox; else guard; fi
  install_pkg "${pkgs[0]}"
  check_libraries
  start
  check_use
  [[ ${#pkgs[@]} -eq 2 ]] && check_upgrade "${pkgs[1]}"
  uninstall
  if [[ "$FAILED" -eq 0 ]]; then info "All checks passed"; else die "$FAILED check(s) failed"; fi
}

main "$@"
