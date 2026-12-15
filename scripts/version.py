"""Verify or bump one product version across its build and packaging files."""

import argparse
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
SEMVER = r"([0-9]+\.[0-9]+\.[0-9]+)"
PRODUCTS = {
    "engine": [
        ("cmd/nodrail/main.go", r'(?m)^const version = "' + SEMVER + '"', 1),
        ("scripts/package.sh", r"(?m)^VERSION=" + SEMVER + "$", 1),
        (
            "plugins/claude-code/.claude-plugin/plugin.json",
            r'"version": "' + SEMVER + '"',
            1,
        ),
        ("plugins/codex/plugin.json", r'"version": "' + SEMVER + '"', 1),
        (
            "tests/package_test.go",
            r'(?:marketplace-|host\+"-|identity.Version != ")' + SEMVER,
            3,
        ),
        ("tests/codex_live_test.go", "nodrail-observe-" + SEMVER, 1),
        ("examples/delivery/exercise.py", "nodrail-observe-" + SEMVER, 1),
    ],
    "python": [("sdk/python/pyproject.toml", r'(?m)^version = "' + SEMVER + '"', 1)],
}


def bump(version, part):
    parts = list(map(int, version.split(".")))
    index = ["major", "minor", "patch"].index(part)
    parts[index] += 1
    return ".".join(str(n if i <= index else 0) for i, n in enumerate(parts))


def inspect(product, part=None):
    records = []
    versions = set()
    for name, pattern, count in PRODUCTS[product]:
        path = ROOT / name
        text = path.read_text()
        matches = re.findall(pattern, text)
        if len(matches) != count:
            raise ValueError(f"{name}: expected {count} version references")
        versions.update(matches)
        records.append((path, pattern, text))
    if len(versions) != 1:
        raise ValueError(f"{product}: inconsistent versions {sorted(versions)}")
    version = versions.pop()
    if not part:
        return version
    new = bump(version, part)
    for path, pattern, text in records:
        path.write_text(re.sub(pattern, lambda m: m[0].replace(version, new), text))
    return new


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("product", choices=PRODUCTS, nargs="?")
    parser.add_argument("part", choices=["patch", "minor", "major"], nargs="?")
    args = parser.parse_args()
    if args.product:
        print(inspect(args.product, args.part))
    else:
        for product in PRODUCTS:
            print(product, inspect(product))
