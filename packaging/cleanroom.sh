#!/usr/bin/env bash
#
# cleanroom.sh — run smoke.sh on a fresh, minimal Ubuntu 26.04 machine (TASK-014).
#
# Usage:
#   sudo packaging/cleanroom.sh [--rebuild] <package> [<upgrade-package>]
#
# Builds a minimal root once with mmdebstrap (cached in out/cache/cleanroom), boots a
# throwaway copy of it with systemd-nspawn, and runs smoke.sh there as the user
# "tester" in a real login session. Nothing is installed on this machine, and the
# copy is deleted when the container stops.
#
# The root has no Node and no PostgreSQL. It has the PGDG apt source for the .deb,
# and the three optional libraries a desktop pulls in (ICU, LDAP, SASL), so the
# .run is tested against what it assumes. Needs: mmdebstrap, systemd-container.
#
#   --rebuild   Build the root again (after a PGDG or Ubuntu update)
#
set -euo pipefail

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly OUT="$(dirname "$SCRIPT_DIR")/out"
readonly ROOT="$OUT/cache/cleanroom/root"
readonly SUITE="resolute"
readonly MIRROR="http://archive.ubuntu.com/ubuntu"
readonly PGDG_KEY="/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg"
readonly PACKAGES="systemd,systemd-sysv,dbus,dbus-user-session,libpam-systemd,sudo,ca-certificates,xz-utils,curl,tzdata,libicu78,libldap2,libsasl2-2"
MACHINE="memorcy-smoke-$$"
WORK=""

info() { printf '==> %s\n' "$*"; }
die()  { printf 'err  %s\n' "$*" >&2; exit 1; }
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; exit "${1:-0}"; }

need() {
  local cmd
  for cmd in "$@"; do command -v "$cmd" >/dev/null 2>&1 || die "$cmd not found (sudo apt install mmdebstrap systemd-container)"; done
}

# CA certificates only, so a TLS-inspecting proxy works inside. Never host keys.
copy_cas() {
  local dest="$1" crt
  mkdir -p "$dest"
  for crt in /usr/local/share/ca-certificates/*.crt; do
    [[ -f "$crt" ]] || continue
    openssl x509 -in "$crt" -noout -ext basicConstraints 2>/dev/null | grep -q 'CA:TRUE' && cp "$crt" "$dest/"
  done
  return 0
}

build_root() {
  local cas="$WORK/cas"
  [[ -f "$PGDG_KEY" ]] || die "$PGDG_KEY not found: set up PGDG on this machine first"
  copy_cas "$cas"
  info "Building a minimal Ubuntu $SUITE root in $ROOT"
  rm -rf "$ROOT" && mkdir -p "$ROOT"
  mmdebstrap --variant=minbase --include="$PACKAGES" \
    --customize-hook="cp $cas/*.crt \"\$1/usr/local/share/ca-certificates/\" 2>/dev/null || true" \
    --customize-hook='chroot "$1" update-ca-certificates >/dev/null' \
    --customize-hook="install -m 644 $PGDG_KEY \"\$1/usr/share/keyrings/pgdg.gpg\"" \
    --customize-hook='printf "Types: deb\nURIs: https://apt.postgresql.org/pub/repos/apt\nSuites: '"$SUITE"'-pgdg\nComponents: main\nSigned-By: /usr/share/keyrings/pgdg.gpg\n" >"$1/etc/apt/sources.list.d/pgdg.sources"' \
    --customize-hook='chroot "$1" apt-get update -q >/dev/null' \
    --customize-hook='chroot "$1" useradd -m -s /bin/bash tester' \
    --customize-hook='echo "tester ALL=(ALL) NOPASSWD:ALL" >"$1/etc/sudoers.d/tester" && chmod 440 "$1/etc/sudoers.d/tester"' \
    --customize-hook='echo cleanroom >"$1/etc/hostname"' \
    "$SUITE" "$ROOT" \
    "deb $MIRROR $SUITE main universe" "deb $MIRROR $SUITE-updates main universe" "deb $MIRROR $SUITE-security main universe"
}

wait_booted() {
  local i
  for i in $(seq 1 60); do
    systemd-run -M "$MACHINE" --wait -q -P systemctl is-system-running --wait >/dev/null 2>&1 && return 0
    sleep 1
  done
  die "the container did not finish booting; see $WORK/boot.log"
}

cleanup() {
  machinectl poweroff "$MACHINE" >/dev/null 2>&1 || true
  [[ -n "$WORK" ]] && rm -rf "$WORK"
}

main() {
  local rebuild=false pkg status
  local -a pkgs=() args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --rebuild) rebuild=true ;;
      -h|--help) usage ;;
      -*)        usage 1 ;;
      *)         pkgs+=("$(realpath "$1")") ;;
    esac
    shift
  done
  [[ ${#pkgs[@]} -ge 1 && ${#pkgs[@]} -le 2 ]] || usage 1
  [[ $EUID -eq 0 ]] || die "run it with sudo: systemd-nspawn needs root"
  need mmdebstrap systemd-nspawn machinectl openssl

  WORK="$(mktemp -d)"
  trap cleanup EXIT
  if "$rebuild" || [[ ! -x "$ROOT/usr/bin/sudo" ]]; then build_root; fi

  mkdir -p "$WORK/pkgs"
  for pkg in "${pkgs[@]}"; do
    install -m 644 "$pkg" "$WORK/pkgs/"
    args+=("/pkgs/$(basename "$pkg")")
  done
  chmod 755 "$WORK/pkgs/"*.run 2>/dev/null || true

  info "Booting a throwaway copy of the root as $MACHINE"
  systemd-nspawn --quiet --boot --ephemeral --directory="$ROOT" --machine="$MACHINE" \
    --bind-ro="$WORK/pkgs:/pkgs" --bind-ro="$SCRIPT_DIR:/packaging" --resolv-conf=bind-host \
    >"$WORK/boot.log" 2>&1 &
  wait_booted

  info "Running smoke.sh as tester: ${args[*]}"
  status=0
  machinectl shell -q "tester@$MACHINE" /bin/bash -lc "/packaging/smoke.sh ${args[*]}; echo \"smoke-exit=\$?\"" \
    | tee "$WORK/smoke.log" || true
  grep -q '^smoke-exit=0' "$WORK/smoke.log" || status=1
  install -m 644 -o "${SUDO_UID:-0}" -g "${SUDO_GID:-0}" "$WORK/smoke.log" "$OUT/cleanroom-$(basename "${pkgs[0]}").log"
  info "Log saved to $OUT/cleanroom-$(basename "${pkgs[0]}").log"
  exit "$status"
}

main "$@"
