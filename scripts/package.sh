#!/bin/sh
set -eu

ROOT=$(CDPATH="" cd -- "$(dirname -- "$0")/.." && pwd)
DIST=${DIST_DIR:-"$ROOT/dist"}
VERSION=0.1.1
TMP=$(mktemp -d "${TMPDIR:-/tmp}/nodrail-package.XXXXXX")
trap 'rm -rf "$TMP"' EXIT HUP INT TERM

mkdir -p "$DIST"
SUMS="$TMP/SHA256SUMS"
: > "$SUMS"

for target in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64; do
  os=${target%-*}
  arch=${target#*-}
  case "$os" in darwin) goos=darwin ;; linux) goos=linux ;; esac
  build="$TMP/$target"
  mkdir -p "$build"
  (cd "$ROOT" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$arch" go build -buildvcs=false -trimpath -ldflags "-s -w" -o "$build/nodrail" ./cmd/nodrail)

  market="$TMP/$target/marketplace"
  mkdir -p "$market/.agents/plugins" "$market/.claude-plugin"
  cp "$ROOT/plugins/marketplace.json" "$market/.agents/plugins/marketplace.json"
  cp "$ROOT/plugins/claude-marketplace.json" "$market/.claude-plugin/marketplace.json"
  for host in claude-code codex; do
	package="$TMP/$target/$host"
	mkdir -p "$package/bin"
	cp -R "$ROOT/plugins/$host/." "$package/"
	install -m 755 "$build/nodrail" "$package/bin/nodrail"
	cp -R "$package" "$market/$host"
	archive="$TMP/nodrail-observe-$host-$VERSION-$target.zip"
	(cd "$package" && zip -q -r "$archive" .)
	cp "$archive" "$DIST/$(basename "$archive")"
	(cd "$DIST" && shasum -a 256 "$(basename "$archive")") >> "$SUMS"
  done
  marketplace_archive="$TMP/nodrail-local-marketplace-$VERSION-$target.zip"
  (cd "$market" && zip -q -r "$marketplace_archive" .)
  cp "$marketplace_archive" "$DIST/$(basename "$marketplace_archive")"
  standalone="$DIST/nodrail-observe-$VERSION-$target"
  install -m 755 "$build/nodrail" "$standalone"
  (cd "$DIST" && shasum -a 256 "$(basename "$marketplace_archive")" "$(basename "$standalone")") >> "$SUMS"
done

cp "$SUMS" "$DIST/SHA256SUMS"
printf 'Packaged version %s for darwin/linux arm64/amd64 in %s\n' "$VERSION" "$DIST"
