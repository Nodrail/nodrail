import json
import os
from pathlib import Path
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from unittest import TestCase
from unittest.mock import patch

import nodrail as nr


class SDKTest(TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = patch.dict(os.environ, NODRAIL_BIN=str(self.root/"recorder"),
                         NODRAIL_STATE_DIR=str(self.root))
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(nr.uninstrument)
        mock = patch("nodrail.client._execute", side_effect=self.execute)
        self.execute_mock = mock.start()
        self.addCleanup(mock.stop)
        self.lines = []
        self.recipe = self.root/"recipe"
        spec = json.loads((Path(__file__).resolve().parents[1]/"nodrail.yaml").read_bytes())
        spec["observe"]["keys"].update({k: {"env": "TEST_"+k} for k in ("a","b","c","d","visit")})
        spec["python"]["lineage"] = dict(keys=["a","b","c","d"], labels=["one","two","three"],
                                         checkpoint="saved",resume_field="ready")
        spec["python"]["intervals"] = {"interval": dict(actor="waiting",identity="task",key="visit",
            category="code",duration="elapsed", start="finished",end="finished", handoff=2)}
        spec["observe"]["shapes"]["process"]["fields"]["elapsed"] = dict(type="integer",optional=True)
        self.recipe.write_text(json.dumps(spec))
        compiler = patch("nodrail.client.load", return_value={
            "recipe": spec, "engine": "stub", "full": "stub"})
        compiler.start()
        self.addCleanup(compiler.stop)
        self.client = nr.instrument(self.recipe)

    def execute(self, args, **kwargs):
        self.lines.append(json.loads(kwargs["input"]))
        return subprocess.CompletedProcess(args,0,'{"status":"accepted"}','')

    def test_numeric_only_and_private_values(self):
        with nr.run("main") as root:
            for n in (False, None, "PRIVATE", -1, float("inf"), float("nan"), 0, 27):
                root.capture("usage", {"stats":{"used":n}, "private":"PRIVATE"})
            root.event("decision", name="ok")  # wrong source class
            root.receipt("decision", name="PRIVATE")  # outside enum
            root.event("finished", other="PRIVATE")
        self.assertNotIn("PRIVATE", json.dumps(self.lines))
        points = [r["data"] for r in self.lines if r["op"]=="record"]
        self.assertEqual([p["available"] for p in points], [False]*6+[True, True])
        self.assertEqual([p["units"] for p in points if "units" in p], [0,27])
        self.assertEqual(self.client.diagnostics()["measurement_missing"], 6)

    def test_threaded_children_and_explicit_close(self):
        with nr.run("main") as root:
            def worker(n):
                with root.child("one") as child:
                    nr.event("finished",code=n)
                child.end()
            with ThreadPoolExecutor(max_workers=8) as pool:
                list(pool.map(worker,range(40)))
        self.assertEqual(len(self.lines),122)
        self.assertEqual(len(set(r["id"] for r in self.lines)),122)
        self.assertTrue(all(r["parent"]==root.id for r in self.lines if "parent" in r))
        self.assertEqual(len(set(r["attempt"] for r in self.lines)),41)

    def test_failed_recorder_preserves_application_exception(self):
        self.execute_mock.side_effect = subprocess.TimeoutExpired("recorder",1)
        with self.assertRaisesRegex(RuntimeError,"application"):
            with nr.run("main"):
                nr.event("finished",code=9)
                raise RuntimeError("application")
        self.assertEqual(self.execute_mock.call_count,3)
        self.assertTrue(self.client.enabled)
        self.assertEqual(self.client.diagnostics()["recorder_timeout"], 3)
        self.execute_mock.side_effect = self.execute
        with nr.run("next") as run:
            self.assertTrue(run.active)
        self.assertEqual([x["op"] for x in self.lines], ["start", "end"])

    def test_busy_replays_the_same_bytes(self):
        self.execute_mock.side_effect = [
            subprocess.CompletedProcess([],3,"","state_unavailable"),
            subprocess.CompletedProcess([],0,'{"status":"duplicate"}',"")]
        root = self.client.run("x").start()
        self.assertTrue(root.active)
        first, retry = self.execute_mock.call_args_list
        self.assertEqual(first.kwargs["input"],retry.kwargs["input"])

    def test_interval_mismatch_and_disabled(self):
        token = nr.begin(self.client,"interval","A",1)
        self.assertTrue(token)
        self.assertEqual(nr.handoff(self.client,"interval","B",token),dict(task="B",visit=""))
        with patch.dict(os.environ,NODRAIL_STATE_DIR="different"):
            self.assertIsNone(nr.finish(self.client,"interval",token,2))
        self.assertEqual(len(self.lines),2)
        keys=nr.handoff(self.client,"interval","A",token)
        self.assertEqual(keys["visit"],json.loads(token)[2])
        self.assertEqual(self.lines[-1]["op"],"end")
        nr.instrument(enabled=False)
        with nr.run("off"):
            nr.receipt("decision",name="ok")
        self.assertEqual(len(self.lines),4)

    def test_checkpoint_conflict_does_not_replace_state(self):
        scope = {"task":"A"}
        first = nr.lineage(self.client,self.root,scope)
        second = nr.lineage(self.client,self.root,scope)
        self.assertEqual(first["a"],second["a"])
        self.assertEqual(first["b"],second["c"])
        self.assertEqual(second["d"],"two")
        checkpoint = self.root/"nodrail.json"
        saved = checkpoint.read_bytes()
        (self.root/"saved").write_text('{"task":"B","ready":true}')
        self.assertIsNone(nr.lineage(self.client,self.root,scope))
        self.assertEqual(checkpoint.read_bytes(),saved)
        (self.root/"saved").write_text('{"task":"A","ready":true}')
        self.assertEqual(nr.lineage(self.client,self.root,scope)["d"],"three")
