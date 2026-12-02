#!/usr/bin/env bash
#
# install.sh — install, upgrade, or remove memorcy for the current user, no root needed.
#
# Usage (from the .run, options after --):
#   ./memorcy-<version>-linux-x64.run [-- options]
#   ~/.local/opt/memorcy/current/install.sh --uninstall [--purge]
#
# Options:
#   --prefix DIR   Install directory (default: ~/.local/opt/memorcy)
#   -y, --yes      Accept every setup step without asking
#   --no-mcp       Do not register the MCP server in ~/.cursor/mcp.json
#   --no-service   Do not install the systemd user service
#   --uninstall    Remove memorcy. Data and config stay unless --purge is given
#   --purge        With --uninstall: also delete the data and config, after a prompt
#   -h, --help     Show this help
#
set -euo pipefail

readonly SRC="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly BIN="$HOME/.local/bin/memorcy"
readonly APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
readonly ICONS="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
readonly UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/memorcy.service"
readonly CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/memorcy"

info() { printf '==> %s\n' "$*"; }
warn() { printf 'warn %s\n' "$*" >&2; }
die()  { printf 'err  %s\n' "$*" >&2; exit 1; }
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; exit "${1:-0}"; }

check_platform() {
  local id="" version_id=""
  # shellcheck disable=SC1091
  [[ -f /etc/os-release ]] && { id="$(. /etc/os-release && echo "${ID:-}")"; version_id="$(. /etc/os-release && echo "${VERSION_ID:-}")"; }
  [[ "$(uname -m)" == "x86_64" ]] || die "this build is for x86_64 (amd64), not $(uname -m)"
  [[ "$id $version_id" == "ubuntu 26.04" ]] || warn "built and tested for Ubuntu 26.04, this is ${id:-unknown} ${version_id:-}"
}

# Only a unit that runs this prefix: a git checkout may own memorcy.service instead.
has_service() { [[ -f "$UNIT" ]] && grep -qF "$1/current/run.sh" "$UNIT"; }

write_wrapper() {
  local prefix="$1"
  mkdir -p "$(dirname "$BIN")"
  # --preserve-symlinks-main keeps the app directory at current/, so the service
  # unit and the MCP entry stay valid across upgrades.
  cat >"$BIN" <<EOF
#!/bin/sh
export MEMORCY_LAUNCHER="$BIN"
export PG_BIN="$prefix/current/pgsql/usr/lib/postgresql/18/bin"
export PG_LIB="$prefix/current/pgsql/lib"
exec "$prefix/current/node/bin/node" --preserve-symlinks-main "$prefix/current/dist/cli/index.js" "\$@"
EOF
  chmod 755 "$BIN"
}

write_desktop() {
  local size
  install -D -m 644 "$SRC/share/memorcy.desktop" "$APPS/memorcy.desktop"
  for size in 64 512; do
    install -D -m 644 "$SRC/share/icons/icon-$size.png" "$ICONS/${size}x${size}/apps/memorcy.png"
  done
}

# Keep the current and the previous version, so `current` can be pointed back.
prune_versions() {
  local prefix="$1" keep="$2" prev="$3" dir
  for dir in "$prefix"/*/; do
    dir="$(basename "$dir")"
    [[ "$dir" == "current" || "$dir" == "$keep" || "$dir" == "$prev" ]] || rm -rf "${prefix:?}/$dir"
  done
}

install_app() {
  local prefix="$1"; shift
  local version prev="" stage
  version="$("$SRC/node/bin/node" -p "require('$SRC/package.json').version")"
  [[ -L "$prefix/current" ]] && prev="$(readlink "$prefix/current")"
  info "Installing memorcy $version into $prefix/$version"
  mkdir -p "$prefix"
  stage="$(mktemp -d "$prefix/.install.XXXXXX")"
  cp -a "$SRC/." "$stage/"
  if [[ "$prev" == "$version" ]] && has_service "$prefix"; then
    systemctl --user stop memorcy.service
  fi
  rm -rf "${prefix:?}/$version"
  mv "$stage" "$prefix/$version"
  ln -sfn "$version" "$prefix/.current.new" && mv -T "$prefix/.current.new" "$prefix/current"
  write_wrapper "$prefix"
  write_desktop
  prune_versions "$prefix" "$version" "$prev"
  info "Running memorcy setup"
  "$BIN" setup "$@" || warn "setup reported a problem. Fix it, then run: memorcy setup"
  if [[ -n "$prev" ]] && has_service "$prefix"; then
    info "Restarting the service (was $prev)"
    systemctl --user restart memorcy.service || warn "restart failed: systemctl --user status memorcy"
  fi
  case ":$PATH:" in *":$(dirname "$BIN"):"*) ;; *) warn "$(dirname "$BIN") is not on PATH. Log out and back in, or add it to PATH" ;; esac
  info "Done. Web UI: http://127.0.0.1:7077"
}

data_dir() {
  local value=""
  [[ -f "$CONFIG_DIR/memorcy.env" ]] && value="$(sed -n 's/^MEM_DATA_DIR=//p' "$CONFIG_DIR/memorcy.env" | sed -E 's/(^|[[:space:]])#.*$//; s/^[[:space:]]+|[[:space:]]+$//g; s/^"(.*)"$/\1/' | tail -1)"
  printf '%s\n' "${value:-$HOME/.local/share/memorcy}"
}

remove_mcp_entry() {
  local node="$1" file="$HOME/.cursor/mcp.json"
  [[ -f "$file" && -x "$node" ]] || return 0
  "$node" -e '
    const fs = require("fs"), [file, bin] = process.argv.slice(1);
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    if (cfg.mcpServers?.memorcy?.command !== bin) process.exit(0);
    delete cfg.mcpServers.memorcy;
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  ' "$file" "$BIN"
}

uninstall() {
  local prefix="$1" purge="$2" data answer
  data="$(data_dir)"
  if has_service "$prefix"; then
    info "Stopping the service"
    systemctl --user disable --now memorcy.service || true
    rm -f "$UNIT"
    systemctl --user daemon-reload || true
  fi
  [[ -x "$prefix/current/run.sh" ]] && "$prefix/current/run.sh" stop >/dev/null 2>&1 || true
  remove_mcp_entry "$prefix/current/node/bin/node"
  rm -f "$BIN" "$APPS/memorcy.desktop" "$ICONS"/{64x64,512x512}/apps/memorcy.png
  rm -rf "${prefix:?}"
  info "Removed memorcy from $prefix"
  if ! "$purge"; then
    info "Kept your data in $data and your config in $CONFIG_DIR"
    return
  fi
  read -r -p "Delete $data and $CONFIG_DIR? This cannot be undone. [y/N] " answer
  if [[ "$answer" =~ ^[Yy] ]]; then
    rm -rf "${data:?}" "${CONFIG_DIR:?}"
    info "Deleted the data and the config"
  else
    info "Kept the data and the config"
  fi
}

main() {
  local prefix="$HOME/.local/opt/memorcy" remove=false purge=false
  # Run as <prefix>/current/install.sh: default to that prefix.
  [[ -L "$(dirname "$SRC")/current" ]] && prefix="$(dirname "$SRC")"
  local -a setup_flags=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --prefix)     [[ $# -ge 2 ]] || usage 1; prefix="$2"; shift ;;
      -y|--yes)     setup_flags+=(--yes) ;;
      --no-mcp)     setup_flags+=(--no-mcp) ;;
      --no-service) setup_flags+=(--no-service) ;;
      --uninstall)  remove=true ;;
      --purge)      purge=true ;;
      -h|--help)    usage ;;
      *)            usage 1 ;;
    esac
    shift
  done
  # makeself runs this from its extraction directory and passes the caller's in USER_PWD.
  prefix="$(cd "${USER_PWD:-$PWD}" && realpath -m "$prefix")"
  if "$remove"; then
    uninstall "$prefix" "$purge"
  else
    "$purge" && die "--purge only goes with --uninstall"
    check_platform
    install_app "$prefix" "${setup_flags[@]}"
  fi
}

main "$@"
