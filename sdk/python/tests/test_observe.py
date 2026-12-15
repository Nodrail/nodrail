"""A stockroom example with no agent roles, checkpoints or dispatch conventions."""
import json
import contextlib
import io
import os
from pathlib import Path
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from unittest import TestCase
from unittest.mock import patch

import nodrail as nr


class ObserveTest(TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = patch.dict(os.environ, NODRAIL_BIN="/fake/recorder")
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(nr.uninstrument)
        self.rows = []
        mock = patch("nodrail.client._execute", side_effect=self.send)
        mock.start()
        self.addCleanup(mock.stop)
        recipe = Path(tmp.name)/"test.json"
        shape = {"fields":{"status":{"type":"string","values":["ok","bad","closed"]}}}
        cfg = {
            "observe": {
                "shapes":{"code":shape},
                "sources":{"quality":{"class":"receipt","shape":"code"},
                           "alert":{"class":"event","shape":"code"}}},
            "python": {
                "runs":{"shift":{}},
                "functions":{
                    "scan":{"target":"run","rules":[
                        {"when":{"args.record.phase":"in"},
                         "start":{"id":"args.record.barcode","actor":"args.record.bin",
                                  "deny":{"when":{"output.open":False},"container":"warehouse",
                                          "event":"alert","constants":{"status":"closed"}}}},
                        {"when":{"args.record.phase":"out"},"end":"args.record.barcode",
                         "receipt":{"format":"key_value_block","header":"CHECK {actor}",
                                    "separator":"=", "from":"args.record.label",
                                    "source":"quality","fields":{"status":"grade"}}}]},
                    "batch":{"rules":[{"on":"raise","when":{"error.type":"ValueError"},
                                     "event":"alert","constants":{"status":"bad"}}]},
                    "audit":{"rules":[{"receipt":{"source":"quality","format":"jsonl",
                             "owner":"bucket","from":"output","fields":{"status":["meta.code",0]}}}]}
                }}}
        recipe.write_text(json.dumps(cfg))
        compiler = patch("nodrail.client.load", return_value={
            "recipe": {**cfg, "observe": {**cfg["observe"], "exporter": {"endpoint_env": "TEST_OTLP"}}},
            "engine": "stub", "full": "stub"})
        compiler.start()
        self.addCleanup(compiler.stop)
        self.client = nr.instrument(recipe)

    def send(self, command, **kw):
        self.rows.append(json.loads(kw["input"]))
        return subprocess.CompletedProcess(command,0,'{"status":"accepted"}',"")

    @staticmethod
    @nr.observe("scan")
    def scan(record, allowed=True):
        return {"open":allowed}

    def test_exact_correlation_and_denials_across_threads(self):
        self.client.bind("shift",None,"root")
        self.scan(dict(phase="in",barcode="root",bin="warehouse"))
        self.scan(dict(phase="in",barcode="denied",bin="A"), False)
        def pair(i):
            key=str(i)
            record=dict(phase="in",barcode=key,bin="A")
            self.scan(record)
            self.scan(record)
            self.scan(dict(phase="out",barcode=key,label="CHECK A\ngrade=ok"))
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(pair,range(25)))
        self.scan(dict(phase="out",barcode="root",label=""))
        self.assertEqual(len([r for r in self.rows if r["op"]=="start"]),26)
        self.assertEqual(len([r for r in self.rows if r["op"]=="end"]),26)
        self.assertEqual({r["attempt"] for r in self.rows if r.get("source")=="quality"},
                         {str(i) for i in range(25)})
        self.assertEqual([r["attempt"] for r in self.rows if r.get("source")=="alert"],["root"])
        self.assertNotIn("denied",json.dumps(self.rows))

    def test_denied_root_creates_only_container(self):
        self.client.bind("shift",None,"root")
        result=self.scan(dict(phase="in",barcode="root",bin="A"),allowed=False)
        self.assertEqual(result,{"open":False})
        self.assertEqual(self.rows[0]["actor"],"warehouse")
        self.assertEqual([r["op"] for r in self.rows],["start","record","end"])

    def test_callback_gaps_and_filters_are_distinct_and_redacted(self):
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            self.scan(dict(phase="in", barcode="PRIVATE", bin="A"))
            self.client.bind("shift", None, "root")
            self.scan(dict(phase="out", barcode="PRIVATE"))
            self.scan(dict(phase="out", barcode="PRIVATE"))
            self.scan(dict(phase="ignored"))
            self.scan(dict(typo="PRIVATE"))
            self.scan(dict(phase="in", barcode="early", bin="A"))
            self.scan(dict(phase="in", barcode="root", bin="A"))
            self.scan(dict(phase="in", barcode="root", bin="A"))
            self.scan(dict(phase="out", barcode="root", label="CHECK PRIVATE\ngrade=ok"))
        self.assertEqual(self.client.diagnostics(), dict(unbound_callback=1, unmatched_end=2,
            filtered=1, condition_unresolved=1, missing_parent=1, duplicate_start=1,
            receipt_unverified=1, open_callbacks=0))
        self.assertNotIn("PRIVATE", errors.getvalue())
        self.assertNotIn("filtered", errors.getvalue())
        self.assertEqual(errors.getvalue().count("unmatched_end"), 1)
        self.assertEqual([r["op"] for r in self.rows], ["start", "end"])

    def test_unmatched_and_ambiguous_receipts(self):
        self.client.bind("shift",None,"root")
        self.scan(dict(phase="in",barcode="root",bin="warehouse"))
        self.scan(dict(phase="out",barcode="ghost",label="CHECK A\ngrade=ok"))
        for i,label in enumerate(["CHECK A\ngrade=ok\nCHECK B\ngrade=bad",
                                  "CHECK A\ngrade=ok\ngrade=bad",
                                  "CHECK A\ngrade=ok\nPRIVATE",
                                  "CHECK A\ngrade=PRIVATE"]):
            self.scan(dict(phase="in",barcode=str(i),bin="A"))
            self.scan(dict(phase="out",barcode=str(i),label=label))
        self.assertFalse(any(r["op"]=="record" for r in self.rows))
        self.assertEqual(sum(r["op"]=="end" for r in self.rows),4)
        self.assertNotIn("PRIVATE",json.dumps(self.rows))

    def test_jsonl_final_owner_and_duplicate_keys(self):
        @nr.observe("audit")
        def read(text):
            return text
        for line in ['{"bucket":"audit","meta.code":["ok"]}',
                     '{"bucket":"other","meta.code":["bad"]}',
                     '{"bucket":"other","bucket":"audit","meta.code":["bad"]}']:
            text='{"bucket":"audit","meta.code":["bad"]}\n'+line
            self.assertIs(read(text),text)
        self.assertEqual([r["data"] for r in self.rows if r["op"]=="record"],[{"status":"ok"}])

    def test_preserve_exception_and_close(self):
        @self.client.observe("batch")
        def fail(exc):
            raise exc
        original=ValueError("PRIVATE")
        with self.assertRaises(ValueError) as caught:
            fail(original)
        self.assertIs(caught.exception,original)
        self.assertEqual([r["op"] for r in self.rows],["start","record","end"])
        self.assertNotIn("PRIVATE",json.dumps(self.rows))

    def test_no_recipe_rules_needed_to_time_a_call(self):
        @nr.observe("inventory")
        def count(items):
            return len(items)
        self.assertEqual(count(["PRIVATE"]),1)
        self.assertEqual([r["op"] for r in self.rows],["start","end"])
        self.assertNotIn("PRIVATE",json.dumps(self.rows))
