"""Installed SDK, real recorder, local collector and crash-only child processes."""
import base64
import collections
import http.server
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

import nodrail
from nodrail.health import activity, backlog
from hardening import Receiver

RECIPE = """version: 1
project: recovery
projection: {names: true}
modules: [execution]
observations:
  batch: {kind: identity, env: TEST_BATCH, share: export}
  outcome: {kind: receipt, fields: {grade: [good, bad]}, share: export}
  batch.quality: {kind: counter, from: outcome, by: [grade]}
python:
  delivery: {mode: durable, timeout_ms: 250, attempts: 2, retry_ms: 5, liveness_key: batch}
"""


def child(mode):
    client = nodrail.Client()
    assert client.enabled
    root = client.run("mix", keys={"batch": mode}).start()
    assert root.active
    if mode == "killed":
        print("started", flush=True)
        signal.pause()
    else:
        with root.child("sample") as stage:
            assert stage.receipt("outcome", grade="good")["status"] == "queued"
        assert root.end()["status"] == "queued"
        # No cleanup handlers or in-memory retries survive this.
        os._exit(25)


def exercise(root, server, binary, reader):
    work = root/"work"
    work.mkdir()
    recipe = work/"nodrail.yaml"
    recipe.write_text(RECIPE)
    state = root/"private"
    proxy = root/"recorder"
    proxy.write_text('#!/bin/sh\nif [ "$1" = record ] && [ -f "$HOME/offline" ]; then exit 75; fi\nexec "$REAL_RECORDER" "$@"\n')
    proxy.chmod(0o700)
    os.environ.update(HOME=str(root), NODRAIL_BIN=str(proxy), REAL_RECORDER=str(binary),
                      NODRAIL_OTLP_ENDPOINT="http://127.0.0.1:%s" % server.server_port,
                      NODRAIL_CONFIG=str(recipe), NODRAIL_ROOT=str(work),
                      NODRAIL_STATE_DIR=str(state), NODRAIL_OTLP_TOKEN="PRIVATE_TOKEN",
                      TEST_BATCH="other-context")
    cmd = [sys.executable, "-B", str(Path(__file__).resolve())]
    server.online = False
    (root/"offline").touch()
    result = subprocess.run(cmd+["restart"], cwd=work, capture_output=True, timeout=12)
    assert result.returncode == 25, result.stderr
    assert backlog(state) == (5,0)
    assert activity(state,"restart",0,999,1,5) == "delivery_pending"
    raw = (state/"python-outbox/pending.sqlite").read_bytes()
    assert b"PRIVATE_TOKEN" not in raw and os.environ["NODRAIL_OTLP_ENDPOINT"].encode() not in raw
    assert (state/"python-outbox/pending.sqlite").stat().st_mode & 0o077 == 0
    (root/"offline").unlink()
    with patch.dict(os.environ, NODRAIL_OTLP_ENDPOINT="http://127.0.0.1:1"):
        other=nodrail.Client()
        assert other.diagnostics()["outbox"]["other_scope"]==5
        assert other.flush() and backlog(state)==(5,0)
    recipe.write_text(RECIPE.replace("batch.quality","batch.other"))
    other=nodrail.Client()
    assert other.diagnostics()["outbox"]["other_scope"]==5 and backlog(state)==(5,0)
    recipe.write_text(RECIPE)
    flushed = subprocess.run([sys.executable,"-B","-m","nodrail","flush"],cwd=work,capture_output=True,timeout=10)
    assert flushed.returncode==0 and backlog(state)==(0,0), flushed.stderr
    assert server.failed.wait(5)
    server.online = True
    for _ in range(50):
        p = subprocess.run([binary, "flush"],cwd=work,capture_output=True,timeout=12)
        if p.returncode==0:
            break
        time.sleep(.15)
    assert p.returncode==0,p.stderr
    def read(signal):
        raw=b"".join(json.dumps(base64.b64encode(x).decode()).encode()+b"\n" for x in server.signals["/v1/"+signal])
        return [json.loads(r) for r in subprocess.check_output([reader,signal],input=raw).splitlines()]
    logs=read("logs")
    assert len(logs)==len({r["nodrail.event.id"] for r in logs})==5
    assert all(r["nodrail.key.batch"]=="restart" for r in logs)
    assert sum(r.get("field.grade")=="good" for r in logs)==1
    assert sum(m["count"] for m in read("metrics") if m["name"]=="nodrail.duration")==2
    assert sum(m["value"] for m in read("metrics") if m["name"]=="batch.quality")==1
    print("PASS 5 buffered records after abrupt exit, destination and recipe isolation, 503 recovery, 2 durations and 1 receipt")
    p=subprocess.Popen(cmd+["killed"],cwd=work,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    try:
        assert p.stdout.readline().strip()=="started"
        assert activity(state,"killed",0,999,1)=="active"
    finally:
        p.kill()
        p.wait(timeout=5)
    assert activity(state,"killed",0,999,1)=="abandoned"
    assert activity(state,"legacy",0,999,1)=="stale"
    assert activity(state,"legacy",900,999,100)=="unknown"
    assert activity(state,"killed",0,999,1,2)=="delivery_pending"
    assert not any(e["op"]=="nodrail.attempt.end" and e.get("nodrail.key.batch")=="killed" for e in read("logs"))
    print("PASS live lock, killed owner, uncertain legacy, deferred delivery, no fabricated end")


if __name__=="__main__":
    if len(sys.argv)==2:
        child(sys.argv[1])
    else:
        with http.server.HTTPServer(("127.0.0.1",0),Receiver) as server,tempfile.TemporaryDirectory() as tmp:
            server.signals=collections.defaultdict(list)
            server.failed=threading.Event()
            threading.Thread(target=server.serve_forever,daemon=True).start()
            try:
                with patch.dict(os.environ,{"PATH":os.environ["PATH"],"PYTHONPATH":os.environ["PYTHONPATH"]},clear=True):
                    exercise(Path(tmp).resolve(),server,Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve())
            finally:
                server.shutdown()
