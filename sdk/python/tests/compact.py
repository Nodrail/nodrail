"""Standalone compact YAML -> Go CLI + installed Python SDK -> loopback OTLP."""
import base64
import collections
import http.server
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time


class Collector(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.signals[self.path].append(raw)
        self.send_response(200)
        self.send_header("Content-Type", "application/x-protobuf")
        self.end_headers()

    def log_message(self, *args):
        pass


def exercise(home, server, binary, reader):
    work = home/"project"
    work.mkdir()
    env = dict(PATH=os.environ["PATH"], HOME=str(home), NODRAIL_ROOT=str(work),
               PYTHONPATH=os.environ["PYTHONPATH"], NODRAIL_BIN=str(binary),
               NODRAIL_OTLP_ENDPOINT="http://127.0.0.1:%s" % server.server_port)

    def cli(*args, expected=0):
        proc = subprocess.run([binary, *args], env=env, cwd=work, timeout=15,
                              capture_output=True, text=True)
        assert proc.returncode == expected, (proc.returncode, proc.stderr)
        return proc.stdout

    def drain():
        for _ in range(60):
            status = json.loads(cli("status"))
            if not status["pending"]:
                assert not status["counters"]["dropped"] and not status["counters"]["stale"]
                return
            time.sleep(.1)
        raise AssertionError(status)

    cli("init")
    config = work/"nodrail.yaml"
    starter = config.read_text()
    assert len(starter.splitlines()) == 3
    assert subprocess.run([binary, "init"], env=env, cwd=work, capture_output=True).returncode
    assert config.read_text() == starter
    assert json.loads(cli("validate"))["valid"]
    assert cli("exec", "--", "sh", "-c", "printf PRIVATE; exit 7", expected=7) == "PRIVATE"
    env["NODRAIL_CONFIG"] = str(config)
    drain()
    # Repeat the documented shell onboarding path. A named command needs
    # no stage, but the state directory must be private.
    command = [sys.executable, "-B", "-m", "nodrail", "run", "checkout", "--", "printf", "2"]
    state = home/"custom-state"
    state.mkdir()
    state.chmod(0o755)
    env["NODRAIL_STATE_DIR"] = str(state)
    rejected = subprocess.run(command, cwd=work, env=env, capture_output=True, text=True, timeout=10)
    assert rejected.returncode == 0 and rejected.stdout == "2"
    assert "state_unavailable" in rejected.stderr and "0700" in rejected.stderr, rejected.stderr
    state.chmod(0o700)
    result = subprocess.run(command, cwd=work, env=env, capture_output=True, text=True, timeout=10)
    assert result.returncode == 0 and result.stdout == "2" and not result.stderr, result
    drain()
    del env["NODRAIL_STATE_DIR"]
    # A different recipe location avoids rotating the first store.
    config = work/"inventory.yaml"
    config.write_text("""version: 1
project: inventory
modules: [execution, ./scale.yaml]
observations:
  batch: {kind: event, fields: {note: string}}
""")
    (work/"scale.yaml").write_text("""observations:
  inventory.units: {kind: counter, from: weigh.output.units, share: export, when: {args.mode: net}}
""")
    env["NODRAIL_CONFIG"] = str(config)
    summary = json.loads(cli("explain"))
    assert summary["fields"] == {"local": ["batch.note"], "export": ["weigh.units"]}
    assert "python" in json.loads(cli("config", "expand"))
    assert "python" not in json.loads(cli("config", "expand", "--engine"))
    script = """import nodrail
assert nodrail.instrument().enabled
@nodrail.observe("weigh")
def weigh(mode):
    return {"units": 23, "note": "PRIVATE"}
assert weigh("gross") == weigh("net")
print("PRIVATE")
"""
    assert cli("exec", "--", sys.executable, "-B", "-c", script) == "PRIVATE\n"
    drain()
    assert all(b"PRIVATE" not in row for group in server.signals.values() for row in group)

    def decode(signal):
        raw = b"".join(b'"'+base64.b64encode(row)+b'"\n' for row in server.signals["/v1/"+signal])
        result = subprocess.check_output([reader, signal], input=raw)
        return [json.loads(row) for row in result.splitlines()]

    points = decode("metrics")
    assert [m["value"] for m in points if m["name"] == "inventory.units"] == [23], points
    assert sum(m["count"] for m in points if m["name"] == "nodrail.duration") == 5, points
    logs = decode("logs")
    assert sum(row.get("nodrail.parent.kind") == "remote" and row["op"] == "nodrail.attempt.start"
               for row in logs) == 2, logs
    print("PASS starter, state permissions, shell exit 7, Python selector, parent links, 5 durations, 23 units, privacy")


if __name__ == "__main__":
    with http.server.HTTPServer(("127.0.0.1", 0), Collector) as server, tempfile.TemporaryDirectory() as tmp:
        server.signals = collections.defaultdict(list)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            exercise(Path(tmp).resolve(), server, *(Path(p).resolve() for p in sys.argv[1:]))
        finally:
            server.shutdown()
