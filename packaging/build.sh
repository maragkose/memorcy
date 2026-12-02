#!/usr/bin/env bash
#
# build.sh — build memorcy packages from this checkout (plan/feature-packaging-v1.md).
#
# Usage:
#   packaging/build.sh [--allow-dirty] deb|run|all
#
# Output goes to out/. The tracked files are copied to out/build and built there,
# then the shipped app is staged in out/stage/app for both formats. The embedding
# model is downloaded once into out/cache/models.
#
set -euo pipefail

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly REPO="$(dirname "$SCRIPT_DIR")"
readonly OUT="$REPO/out"
readonly BUILD="$OUT/build"
readonly APP="$OUT/stage/app"
readonly MODEL="Xenova/bge-small-en-v1.5"

info() { printf '==> %s\n' "$*"; }
die()  { printf 'err  %s\n' "$*" >&2; exit 1; }
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; exit "${1:-0}"; }

need() {
  local cmd
  for cmd in "$@"; do command -v "$cmd" >/dev/null 2>&1 || die "$cmd not found"; done
}

version() { node -p "require('$REPO/package.json').version"; }

check_clean() {
  [[ -z "$(git -C "$REPO" status --porcelain --untracked-files=no)" ]] \
    || die "uncommitted changes. Commit them, or pass --allow-dirty"
}

# Tracked files only, so local data, .env, and node_modules never reach a package.
copy_sources() {
  info "Copying tracked files to $BUILD"
  rm -rf "$BUILD" && mkdir -p "$BUILD"
  git -C "$REPO" ls-files -z | tar -C "$REPO" --null -T - -cf - | tar -C "$BUILD" -xf -
}

build_app() {
  info "Building the app and the web UI"
  # The embedder runs on the CPU: skip onnxruntime's CUDA download.
  ( cd "$BUILD" && ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci --no-audit --no-fund && npm run build )
  ( cd "$BUILD/web" && npm ci --no-audit --no-fund && npm run build )
}

# Keep onnxruntime's linux-x64 CPU binaries. The Node build of transformers.js
# never loads onnxruntime-web. surrealdb lists typescript as a dependency but
# never imports it.
prune_runtime() {
  local nm="$1/node_modules" ort="$1/node_modules/onnxruntime-node/bin/napi-v3"
  rm -rf "$nm/onnxruntime-web" "$ort/darwin" "$ort/win32" "$ort/linux/arm64" "$nm"/@img/*linuxmusl* \
    "$nm"/@modelcontextprotocol/sdk/dist/{cjs,esm}/examples "$nm/typescript"
  rm -f "$ort"/linux/x64/libonnxruntime_providers_{cuda,tensorrt}.so
  strip --strip-unneeded "$ort/linux/x64/onnxruntime_binding.node"
  # npm leaves lint, ignore, and CI files that nothing reads at runtime.
  find "$nm" -type f -name '.*' -delete
  find "$nm" -type f -exec chmod 644 {} +
}

fetch_model() {
  local cache="$OUT/cache/models"
  if [[ ! -f "$cache/$MODEL/onnx/model_quantized.onnx" ]]; then
    info "Downloading $MODEL into $cache"
    node -e "import('$BUILD/dist/embed/transformers.js').then((m) => m.fetchModel('$MODEL', '$cache'))"
  fi
  mkdir -p "$APP/share/models"
  cp -a "$cache/." "$APP/share/models/"
}

write_licenses() {
  local file="$APP/THIRD-PARTY-LICENSES"
  node "$SCRIPT_DIR/licenses.mjs" "$APP" "$file"
  printf '\n%s\n\n%s\n%s\n' "$(printf '%.0s-' {1..72})" \
    "$MODEL (share/models), converted from BAAI/bge-small-en-v1.5" \
    "License: MIT" >>"$file"
}

stage() {
  need node npm git tar
  copy_sources
  build_app
  info "Staging the app in $APP"
  rm -rf "$OUT/stage" && mkdir -p "$APP/share" "$APP/web"
  cp -a "$BUILD"/{dist,package.json,package-lock.json,run.sh,LICENSE} "$APP/"
  cp -a "$BUILD/web/dist" "$APP/web/dist"
  cp "$BUILD/.env.example" "$APP/share/memorcy.env.example"
  cp "$BUILD"/test/{golden-queries.txt,paraphrase-queries.tsv,keyword-queries.tsv} "$APP/share/"
  cp -a "$BUILD/node_modules" "$APP/"
  ( cd "$APP" && npm prune --omit=dev --no-audit --no-fund >/dev/null )
  prune_runtime "$APP"
  fetch_model
  write_licenses
}

# Debian copyright file: memorcy's MIT license, then a pointer to the bundled ones.
write_copyright() {
  local license="$APP/LICENSE"
  printf 'Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/\n'
  printf 'Upstream-Name: memorcy\n\nFiles: *\n'
  printf 'Copyright: %s\n' "$(sed -n 's/^Copyright (c) //p' "$license" | head -1)"
  printf 'License: MIT\n'
  sed -n '3,$p' "$license" | sed -e 's/^$/./' -e 's/^/ /'
  printf '\nFiles: usr/lib/memorcy/node_modules/* usr/lib/memorcy/share/models/*\n'
  printf 'Copyright: see /usr/share/doc/memorcy/THIRD-PARTY-LICENSES\n'
  printf 'License: various\n See /usr/share/doc/memorcy/THIRD-PARTY-LICENSES for each package and its license text.\n'
}

write_changelog() {
  printf 'memorcy (%s) unstable; urgency=medium\n\n  * Built from commit %s.\n\n -- %s  %s\n' \
    "$1" "$(git -C "$REPO" rev-parse --short HEAD)" \
    "$(sed -n 's/^Maintainer: //p' "$SCRIPT_DIR/deb/control.in")" "$(date -R)"
}

build_deb() {
  need dpkg-deb
  local v root deb
  v="$(version)"
  root="$OUT/deb-root"
  deb="$OUT/memorcy_${v}_amd64.deb"
  info "Building $deb"
  rm -rf "$root"
  mkdir -p "$root/DEBIAN" "$root/usr/lib" "$root/usr/bin" "$root/usr/lib/systemd/user" \
    "$root/usr/share/applications" "$root/usr/share/doc/memorcy"
  cp -a "$APP" "$root/usr/lib/memorcy"
  printf '#!/bin/sh\nexport MEMORCY_LAUNCHER=/usr/bin/memorcy\nexec node /usr/lib/memorcy/dist/cli/index.js "$@"\n' >"$root/usr/bin/memorcy"
  chmod 755 "$root/usr/bin/memorcy"
  install -m 644 "$SCRIPT_DIR/deb/memorcy.service" "$root/usr/lib/systemd/user/"
  install -m 644 "$SCRIPT_DIR/memorcy.desktop" "$root/usr/share/applications/"
  local size
  for size in 64 512; do
    install -D -m 644 "$BUILD/web/public/icon-$size.png" "$root/usr/share/icons/hicolor/${size}x${size}/apps/memorcy.png"
  done
  write_copyright >"$root/usr/share/doc/memorcy/copyright"
  mv "$root/usr/lib/memorcy/THIRD-PARTY-LICENSES" "$root/usr/share/doc/memorcy/"
  write_changelog "$v" | gzip -9n >"$root/usr/share/doc/memorcy/changelog.gz"
  install -D -m 644 "$SCRIPT_DIR/deb/lintian-overrides" "$root/usr/share/lintian/overrides/memorcy"
  chmod -R u+rwX,go+rX,go-w "$root"
  sed -e "s/@VERSION@/$v/" -e "s/@SIZE@/$(du -sk "$root/usr" | cut -f1)/" "$SCRIPT_DIR/deb/control.in" >"$root/DEBIAN/control"
  install -m 755 "$SCRIPT_DIR/deb/postinst" "$root/DEBIAN/"
  dpkg-deb --root-owner-group -Zxz --build "$root" "$deb" >/dev/null
  info "Built $deb ($(du -h "$deb" | cut -f1))"
  if command -v lintian >/dev/null 2>&1; then
    lintian --fail-on error "$deb" || die "lintian found errors"
  fi
}

build_run() {
  need makeself curl apt-get dpkg-deb
  local v root run size
  v="$(version)"
  root="$OUT/run-root"
  run="$OUT/memorcy-$v-linux-x64.run"
  info "Building $run"
  rm -rf "$root"
  cp -a "$APP" "$root"
  "$SCRIPT_DIR/run/fetch.sh" "$root"
  install -m 755 "$SCRIPT_DIR/run/install.sh" "$root/install.sh"
  install -m 644 "$SCRIPT_DIR/memorcy.desktop" "$root/share/memorcy.desktop"
  for size in 64 512; do
    install -D -m 644 "$BUILD/web/public/icon-$size.png" "$root/share/icons/icon-$size.png"
  done
  mkdir -p "$root/LICENSES"
  mv "$root/THIRD-PARTY-LICENSES" "$root/LICENSES/npm-and-model"
  cp "$root/node/LICENSE" "$root/LICENSES/node"
  mv "$root/pgsql/licenses/"* "$root/LICENSES/" && rmdir "$root/pgsql/licenses"
  chmod -R u+rwX,go+rX,go-w "$root"
  makeself --xz --nox11 --tar-quietly "$root" "$run" "memorcy $v" ./install.sh >/dev/null
  info "Built $run ($(du -h "$run" | cut -f1))"
}

main() {
  local allow_dirty=false target=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --allow-dirty) allow_dirty=true ;;
      -h|--help)     usage ;;
      deb|run|all)   target="$1" ;;
      *)             usage 1 ;;
    esac
    shift
  done
  [[ -n "$target" ]] || usage 1
  "$allow_dirty" || check_clean
  stage
  case "$target" in
    deb) build_deb ;;
    run) build_run ;;
    all) build_deb; build_run ;;
  esac
}

main "$@"
