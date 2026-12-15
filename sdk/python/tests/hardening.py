"""Installed-wheel regression test. All state, traffic and data are disposable."""
import base64
import collections
import contextlib
import csv
import http.server
import io
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import nodrail
from compact import Collector


ROOT = """version: 1
project: photovoltaic
modules: [execution, ./power.yaml]
"""
MODULE = """observations:
  energy: {kind: event, share: export, fields: {wh: integer}}
  solar.wh: {kind: counter, from: energy.wh}
  grade: {kind: receipt, fields: {quality: [ok, gap]}, share: export}
  solar.quality: {kind: counter, from: grade, by: [quality]}
python:
  functions:
    integrate:
      rules:
        - when: {args.mode: publish}
          event: energy
          fields: {wh: output.wh}
          receipt: {source: grade, format: json, from: output.report, owner: meter, fields: {quality: flag}}
    sample:
      rules:
        - event: energy
          fields: {wh: output.wh}
"""


class Receiver(Collector):
    def do_POST(self):
        if self.server.online:
            return super().do_POST()
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(503)
        self.send_header("Retry-After", "1")
        self.end_headers()
        self.server.failed.set()


def integrate(raw, mode):
    # Four quarter-hour readings per row. Exclude invalid samples.
    values = [int(x) for x in next(csv.reader([raw])) if x.isdecimal()]
    report = dict(meter="integrate", flag="ok" if len(values) == 4 else "gap")
    return dict(wh=sum(values)//4, report=json.dumps(report), private=raw)


def test(root, binary, reader, server):
    work = root/"workspace"
    work.mkdir()
    recipe = work/"nodrail.yaml"
    mod = work/"power.yaml"
    recipe.write_text(ROOT)
    mod.write_text(MODULE)
    os.environ.update(HOME=str(root), NODRAIL_ROOT=str(work), NODRAIL_BIN=str(binary),
                      NODRAIL_CONFIG=str(recipe), NODRAIL_STATE_DIR=str(root/"state"),
                      NODRAIL_OTLP_ENDPOINT="http://127.0.0.1:%s" % server.server_port)

    def cli(*args):
        return subprocess.run([binary, *args], cwd=work, capture_output=True, timeout=8, text=True)

    def status():
        return json.loads(cli("status").stdout)

    def drain():
        for _ in range(120):
            state = status()
            if not state["pending"] and not state["draining"]:
                assert not state["counters"]["dropped"] and not state["counters"]["stale"], state
                return state
            if not state["draining"] and not state.get("deferred"):
                cli("flush")
            time.sleep(.05)
        raise AssertionError(state)

    def read(signal):
        raw = b"".join(b'"'+base64.b64encode(row)+b'"\n' for row in server.signals["/v1/"+signal])
        output = subprocess.check_output([reader, signal], input=raw)
        return [json.loads(row) for row in output.splitlines()]

    def values(name):
        return sorted(x["value"] for x in read("metrics") if x["name"] == name)

    expanded = cli("config", "expand")
    assert expanded.returncode == 0, expanded.stderr
    for fmt in ("compact", "expanded"):
        for bad in ("evnt", "retrun"):
            if fmt == "compact":
                mod.write_text(MODULE.replace("          event: energy", "          evnt: energy" if bad=="evnt"
                                              else "          on: retrun\n          event: energy", 1))
            else:
                bundle = json.loads(expanded.stdout)
                rule = bundle["python"]["functions"]["integrate"]["rules"][0]
                if bad == "evnt":
                    rule["evnt"] = rule.pop("event")
                else:
                    rule["on"] = "retrun"
                recipe.write_text(json.dumps(bundle))
            result = cli("validate")
            assert result.returncode == 2 and "python.functions.integrate.rules[0]." in result.stderr, result
            with contextlib.redirect_stderr(io.StringIO()) as warnings:
                invalid = nodrail.Client()
                assert not invalid.enabled and invalid.diagnostics()["recipe_invalid_or_incompatible"] == 1
            assert "recipe_invalid_or_incompatible" in warnings.getvalue()
    assert not server.signals
    recipe.write_text(ROOT)
    mod.write_text(MODULE)
    print("PASS both typos rejected by validate and SDK for compact and expanded recipes")

    client = nodrail.Client()
    assert client.enabled
    fn = client.observe("integrate")(integrate)
    assert fn("100,200,300,400", "publish")["wh"] == 250
    assert fn("100,PRIVATE,300,400", "publish")["wh"] == 200
    assert fn("100,200,300,400", "preview")["wh"] == 250
    with contextlib.redirect_stderr(io.StringIO()) as warnings:
        missing = client.observe("sample")(lambda: {"private": "PRIVATE"})
        for _ in range(3):
            assert missing()["private"] == "PRIVATE"
        wrong_owner = client.observe("integrate")(lambda mode: dict(wh=17, report='{"meter":"PRIVATE","flag":"ok"}'))
        wrong_owner("publish")
    assert client.diagnostics() == dict(projection_missing=3, receipt_unverified=1, filtered=1, open_callbacks=0)
    assert warnings.getvalue().count("projection_missing")==1 and "PRIVATE" not in warnings.getvalue()
    drain()
    assert values("solar.wh")==[17,200,250]
    assert values("solar.quality")==[1,1]
    assert sorted(x["by"]["quality"] for x in read("metrics") if x["name"]=="solar.quality")==["gap","ok"]
    print("PASS solar energy, gap classification, filter, missing projections and receipt ownership")

    # Preserve the accepted start across a real outage, a transitive module
    # edit, an invalid recipe and a changed destination. Recover at the same endpoint.
    server.online=False
    span=client.run("sensor").start()
    assert span.active and server.failed.wait(5)
    before=status()
    assert before["pending"]>0
    with contextlib.redirect_stderr(io.StringIO()) as warnings:
        mod.write_text(MODULE.replace("output.wh","output.private"))
        assert not span.event("energy",wh=987)
        assert client.diagnostics()["recipe_changed"]==1,client.diagnostics()
        mod.write_text("invalid: [")
        assert not span.event("energy",wh=987)
        mod.write_text(MODULE.replace("solar.wh","solar.watts"))
        assert not span.event("energy",wh=987)
        mod.write_text(MODULE+"\n# formatting only\n")
        with patch.dict(os.environ,NODRAIL_OTLP_ENDPOINT="http://127.0.0.1:1"):
            assert not span.event("energy",wh=987)
    assert client.diagnostics()["destination_changed"]==1
    assert client.diagnostics()["recipe_changed"]==2
    assert client.diagnostics()["recorder_rejected"]==1
    after=status()
    assert after["pending"]==before["pending"] and after["counters"]["stale"]==0
    server.online=True
    assert span.event("energy",wh=11)
    assert span.end()
    drain()
    assert values("solar.wh")==[11,17,200,250]
    print("PASS queued start survived 503, rule, syntax, metric and destination edits; original recipe recovered")

    for concurrency in (1,8,32):
        n = 32
        plain = lambda i: integrate(f"{i*4},0,0,0","publish")
        wrapped = client.observe("sample")(plain)
        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            def timed(f):
                t=time.perf_counter()
                value=f()
                return value,(time.perf_counter()-t)*1000
            control=[v for v,_ in pool.map(lambda i:timed(lambda:plain(i)),range(n))]
            t=time.perf_counter()
            result=list(pool.map(lambda i:timed(lambda:wrapped(i)),range(n)))
            wall=time.perf_counter()-t
        assert [v for v,_ in result]==control
        ms=sorted(d for _,d in result)
        drain()
        print("workers=%d calls=%d p50=%.1fms p95=%.1fms throughput=%.1f/s" %
              (concurrency,n,statistics.median(ms),ms[math.ceil(.95*n)-1],n/wall))
    assert values("solar.wh")==sorted([11,17,200,250]+list(range(32))*3),client.diagnostics()
    assert sum(m["count"] for m in read("metrics") if m["name"]=="nodrail.duration")==104
    rows=read("logs")
    assert len({r["nodrail.event.id"] for r in rows})==len(rows)==310
    assert all(b"PRIVATE" not in row for group in server.signals.values() for row in group)
    print("PASS 104 durations, 100 energy points, 2 quality points, 310 unique logs, privacy")


if __name__=="__main__":
    with http.server.HTTPServer(("127.0.0.1",0),Receiver) as server, tempfile.TemporaryDirectory() as tmp:
        server.signals=collections.defaultdict(list)
        server.online=True
        server.failed=threading.Event()
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            with patch.dict(os.environ, {"PATH":os.environ["PATH"]},clear=True):
                test(Path(tmp).resolve(),Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve(),server)
        finally:
            server.shutdown()
