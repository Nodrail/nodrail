"""Disposable, offline Docker exercise. Run from observe-core with python3 -B."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from fixture import PRIVATE, batch

HERE = Path(__file__).resolve().parent
COLLECTOR = "otel/opentelemetry-collector-contrib:0.167.0"
BASE = "alpine:latest"


def docker(*args, stdin=None, timeout=100):
    p = subprocess.run(["docker", *args], input=stdin, text=True, capture_output=True, timeout=timeout)
    if p.returncode:
        raise RuntimeError(f"docker {args[0]} failed: {p.stderr[-800:]} {p.stdout[-350:]}")
    return p.stdout.strip()


@contextmanager
def container(*args):
    cid = docker("run", "-d", "--pull=never", *args)
    try:
        yield cid
    finally:
        docker("rm", "-f", cid)


@contextmanager
def lab(out, recipe=HERE / "nodrail.yaml"):
    arch = docker("image", "inspect", BASE, "--format", "{{.Architecture}}")
    binary = HERE.parents[1] / "dist" / f"nodrail-observe-0.1.0-linux-{arch}"
    if not binary.is_file():
        raise RuntimeError("Run make package in observe-core first")
    with container("--network", "none", "--user", f"{os.getuid()}:{os.getgid()}",
                   "-v", f"{HERE}/collector.yaml:/collector.yaml:ro",
                   "-v", f"{out}:/out", COLLECTOR, "--config=/collector.yaml") as collector:
        with container("--network", "container:"+collector, "--read-only",
                       "--tmpfs", "/state:rw,nosuid,nodev,size=128m",
                       "-v", f"{binary}:/nodrail:ro", "-v", f"{recipe}:/recipe.yaml:ro",
                       "-e", "NODRAIL_OTLP_ENDPOINT=http://127.0.0.1:4318",
                       "-e", "NODRAIL_CONFIG=/recipe.yaml", BASE, "sleep", "300") as runner:
            for _ in range(50):
                if "Everything is ready" in docker("logs", collector):
                    break
                if list(out.glob("*.jsonl")):
                    break
                time.sleep(.1)
            yield runner
        docker("stop", "--time", "10", collector)


def produce(runner, shard):
    expected, lines = batch(shard)
    def cli(*args, stdin=None):
        return docker("exec", "-i", "-e", f"NODRAIL_STATE_DIR=/state/shard-{shard}",
                      runner, "/nodrail", *args, stdin=stdin)
    acks = [json.loads(a) for a in cli("record", stdin=lines).splitlines()]
    assert len(acks) == len(lines.splitlines())
    assert sum(a["status"] == "duplicate" for a in acks) == len(expected)
    assert all(a["status"] in ("accepted","duplicate") for a in acks)
    for _ in range(100):
        status = json.loads(cli("status"))
        if not status["pending"] and not status["draining"]:
            break
        time.sleep(.1)
    assert status["pending"] == 0 and not status["counters"].get("dropped"), status
    return expected


def main():
    if not __debug__:
        raise SystemExit("Run without -O so test assertions are active")
    with tempfile.TemporaryDirectory(prefix="delivery-") as tmp:
        out = Path(tmp).resolve()
        with lab(out) as runner:
            with ThreadPoolExecutor(max_workers=3) as pool:
                expected = {key:value for group in pool.map(lambda s: produce(runner,s),range(10))
                            for key,value in group.items()}
            docker("exec", runner, "sh", "-c",
                   'if grep -r -q "$1" /state; then exit 1; fi', "scan", PRIVATE)
        for signal in ("logs","traces","metrics"):
            raw = (out / (signal+".jsonl")).read_bytes()
            assert raw and PRIVATE.encode() not in raw
        from report import verify
        verify(out, expected)


if __name__ == "__main__":
    main()
