#!/bin/sh
set -eu
root=$(CDPATH="" cd -- "$(dirname -- "$0")/.." && pwd)
dist=${DIST_DIR:-"$root/dist"}
mkdir -p "$dist"
dist=$(cd "$dist" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
mkdir "$tmp/nodrail"
cd "$root/sdk/python"
cp pyproject.toml setup.py MANIFEST.in LICENSE PACKAGE.md README.md nodrail.yaml "$tmp/"
cp nodrail/*.py nodrail/shell.sh "$tmp/nodrail/"
cd "$tmp"
set -- --outdir "$tmp/packages"
if [ "${NODRAIL_BUILD_NO_ISOLATION:-0}" = 1 ]; then
  set -- "$@" --no-isolation
fi
python3 -m build "$@"
python3 -m twine check --strict packages/*
cd packages
for file in *.whl *.tar.gz; do
  cp "$file" "$dist/"
  shasum -a 256 "$file"
done > "$dist/PYTHON-SHA256SUMS"
