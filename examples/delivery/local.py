"""Run one JSONL batch against the isolated local collector used by the delivery demo."""
import argparse
import json
from pathlib import Path
import sys
import tempfile
import time

from exercise import docker, lab


def main():
    demo = Path(__file__).resolve().parents[1] / "dispatcher"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("recipe", nargs="?", type=Path, help="With a YAML recipe, read JSONL from stdin")
    args = parser.parse_args()
    recipe = args.recipe.resolve(strict=True) if args.recipe else demo / "nodrail.yaml"
    lines = sys.stdin.read() if args.recipe else (demo / "dispatch.jsonl").read_text()
    if not lines.strip():
        parser.error("No observations received. Check the producer's exit status.")
    out = Path(tempfile.mkdtemp(prefix="nodrail-local-")).resolve()
    print(f"Local OTLP files in {out}", flush=True)
    with lab(out, recipe) as runner:
        def cli(command, stdin=None):
            env = [] if args.recipe else ["-e", "SAMPLE_WORK=sample-01"]
            return docker("exec", "-i", *env, "-e", "NODRAIL_STATE_DIR=/state/local",
                          runner, "/nodrail", command, stdin=stdin)

        acks = [json.loads(row) for row in cli("record", lines).splitlines()]
        if len(acks) != sum(bool(row.strip()) for row in lines.splitlines()):
            raise SystemExit("Missing acknowledgements")
        for _ in range(150):
            status = json.loads(cli("status"))
            if not any(status[k] for k in ("pending", "inflight", "draining")):
                break
            time.sleep(.1)
        else:
            raise SystemExit("Local delivery did not finish")
        print(json.dumps(status["counters"], sort_keys=True))
        if status["counters"].get("dropped"):
            raise SystemExit("Some signals were dropped")
    if not (out / "logs.jsonl").stat().st_size:
        raise SystemExit("Collector received no logs")


if __name__ == "__main__":
    main()
