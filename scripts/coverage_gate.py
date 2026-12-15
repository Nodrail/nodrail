"""Count instrumented Go statements in the core packages, excluding CLI subprocesses."""

from pathlib import Path
import sys

minimum = {
    "engine": 75,
    "config": 70,
    "hosts": 70,
    "input": 60,
    "signals": 65,
    "transport": 75,
}
totals = {name: [0, 0] for name in minimum}
for row in Path(sys.argv[1]).read_text().splitlines()[1:]:
    source, size, hits = row.rsplit(" ", 2)
    name = Path(source).parent.name
    if name in totals:
        totals[name][0] += int(size) if int(hits) else 0
        totals[name][1] += int(size)

failed = []
for name, (covered, total) in totals.items():
    percent = 100 * covered / total if total else 0
    print(f"{name}: {percent:.1f}% ({minimum[name]}% required)")
    if percent < minimum[name]:
        failed.append(name)
if failed:
    raise SystemExit("Insufficient coverage: " + ", ".join(failed))
