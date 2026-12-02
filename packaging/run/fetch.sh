#!/usr/bin/env bash
#
# fetch.sh — download Node and PostgreSQL for the .run and unpack them.
#
# Usage:
#   packaging/run/fetch.sh <dest>
#
# Fills <dest>/node and <dest>/pgsql from the files pinned in checksums.txt.
# Downloads are cached in out/cache/run. The .deb files come from apt, so the
# build machine needs the PGDG apt source.
#
set -euo pipefail

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly CACHE="$(dirname "$(dirname "$SCRIPT_DIR")")/out/cache/run"
readonly SUMS="$SCRIPT_DIR/checksums.txt"
# What run.sh and src/store/pg/maintenance.ts call.
readonly PG_TOOLS=(postgres initdb pg_ctl pg_isready psql createdb pg_dump pg_restore)

info() { printf '==> %s\n' "$*"; }
die()  { printf 'err  %s\n' "$*" >&2; exit 1; }
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; exit "${1:-0}"; }

pinned() { grep -vE '^\s*(#|$)' "$SUMS" | awk '{print $2}'; }

download() {
  local file="$1"
  [[ -f "$CACHE/$file" ]] && return 0
  info "Downloading $file"
  case "$file" in
    node-v*)
      local v="${file#node-}"
      curl -fsSL --retry 3 -o "$CACHE/$file.part" "https://nodejs.org/dist/${v%%-linux-*}/$file"
      mv "$CACHE/$file.part" "$CACHE/$file" ;;
    *.deb)
      local name="${file%%_*}" rest="${file#*_}"
      ( cd "$CACHE" && apt-get download -q "$name=${rest%_*}" >/dev/null ) ;;
    *) die "do not know how to fetch $file" ;;
  esac
}

unpack_node() {
  local dest="$1" tarball
  tarball="$(pinned | grep '^node-')"
  local top="${tarball%.tar.xz}"
  rm -rf "$dest/node" && mkdir -p "$dest/node"
  tar -xJf "$CACHE/$tarball" -C "$dest/node" --strip-components=1 "$top/bin/node" "$top/LICENSE"
}

# Keep the share files, the extensions, and the tools memorcy calls. Libraries the
# Ubuntu 26.04 desktop may lack go to pgsql/lib (run.sh puts it on LD_LIBRARY_PATH).
unpack_pgsql() {
  local dest="$1" deb tmp tool
  tmp="$(mktemp -d)"
  for deb in $(pinned | grep '\.deb$'); do dpkg-deb -x "$CACHE/$deb" "$tmp"; done
  rm -rf "$dest/pgsql" && mkdir -p "$dest/pgsql/usr/lib/postgresql/18/bin" "$dest/pgsql/usr/share" "$dest/pgsql/lib"
  for tool in "${PG_TOOLS[@]}"; do
    cp -a "$tmp/usr/lib/postgresql/18/bin/$tool" "$dest/pgsql/usr/lib/postgresql/18/bin/"
  done
  cp -a "$tmp/usr/lib/postgresql/18/lib" "$dest/pgsql/usr/lib/postgresql/18/"
  rm -rf "$dest/pgsql/usr/lib/postgresql/18/lib/bitcode"
  cp -a "$tmp/usr/share/postgresql" "$dest/pgsql/usr/share/"
  rm -rf "$dest/pgsql/usr/share/postgresql/18/man"
  cp -a "$tmp"/usr/lib/x86_64-linux-gnu/{libpq,liburing,libnuma}.so.* "$dest/pgsql/lib/"
  mkdir -p "$dest/pgsql/licenses"
  for deb in libpq5 postgresql-18 postgresql-18-pgvector postgresql-18-pg-textsearch liburing2 libnuma1; do
    cp "$tmp/usr/share/doc/$deb/copyright" "$dest/pgsql/licenses/$deb.copyright"
  done
  rm -rf "$tmp"
}

main() {
  [[ $# -eq 1 && "$1" != -* ]] || usage 1
  local dest="$1" file
  mkdir -p "$CACHE" "$dest"
  for file in $(pinned); do download "$file"; done
  ( cd "$CACHE" && grep -vE '^\s*(#|$)' "$SUMS" | sha256sum --quiet -c - ) || die "checksum mismatch in $CACHE"
  unpack_node "$dest"
  unpack_pgsql "$dest"
}

main "$@"
