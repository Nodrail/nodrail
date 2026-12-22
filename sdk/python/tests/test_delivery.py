"""Failure boundaries independent of any particular producer."""
import json
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

from nodrail import Client
from nodrail.health import activity


class Delivery(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.recipe=self.root/"recipe"
        spec=json.loads((Path(__file__).parents[1]/"nodrail.yaml").read_bytes())
        spec["python"]["delivery"]={"mode":"durable","attempts":2,"retry_ms":1,"liveness_key":"task"}
        spec["observe"]["limits"]={"queue_items":12,"ttl_seconds":86400}
        self.spec=spec
        env=patch.dict(os.environ, {"NODRAIL_BIN":str(self.root/"binary"),"NODRAIL_CONFIG":str(self.recipe),
                                    "NODRAIL_STATE_DIR":str(self.root),"NODRAIL_OTLP_ENDPOINT":"http://127.0.0.1:1234"},clear=True)
        load=patch("nodrail.client.load",return_value=dict(recipe=spec,engine="engine",full="full"))
        for p in (env,load):
            p.start()
            self.addCleanup(p.stop)
        self.calls=[]
        self.down=True
        rec=patch("nodrail.client._execute",side_effect=self.execute)
        self.mock=rec.start()
        self.addCleanup(rec.stop)

    def execute(self,cmd,**kw):
        self.calls.append(kw["input"])
        if self.down:
            raise OSError("PRIVATE")
        return subprocess.CompletedProcess(cmd,0,'{"status":"accepted"}',"")

    def test_outbox_rejects_workspace_and_alias_before_writing(self):
        workspace = self.root / "project"
        workspace.mkdir()
        alias = self.root / "alias"
        alias.symlink_to(workspace, target_is_directory=True)
        for base in (workspace, alias):
            with patch.dict(os.environ, NODRAIL_ROOT=str(workspace),
                            NODRAIL_STATE_DIR=str(base / "private")):
                c = Client()
                self.assertFalse(c.enabled)
                self.assertFalse((workspace / "private").exists())

    def test_down_through_start_child_and_end(self):
        c=Client()
        with c.run("a",keys={"task":"id"}) as root:
            with root.child("b") as child:
                self.assertEqual(child.receipt("decision",name="ok")["status"],"queued")
            self.assertEqual(activity(self.root,"id",0,10,1),"active")
        self.assertEqual(c.diagnostics()["outbox"]["pending"],5)
        first=self.calls[0]
        self.assertEqual(set(self.calls),{first})
        self.down=False
        self.calls.clear()
        other=Client()
        self.assertTrue(other.flush())
        self.assertEqual(first,self.calls[0])
        events=[json.loads(line) for line in self.calls]
        self.assertEqual([r["op"] for r in events],["start","start","record","end","end"])
        self.assertEqual(len({r["id"] for r in events}),5)
        self.assertEqual(events[1]["parent"],events[0]["attempt"])
        self.assertEqual(other.diagnostics()["outbox"]["pending"],0)

    def test_poison_row_does_not_block_new_runs(self):
        self.down=False
        c=Client()
        with c.run("a") as root:
            self.mock.side_effect=[subprocess.CompletedProcess([],1,'{"status":"rejected"}',"")]
            self.assertFalse(root.event("finished",code=3))
            self.mock.side_effect=self.execute
        with c.run("b") as root:
            self.assertTrue(root.active)
        self.assertFalse(c.flush())
        self.assertEqual(c.diagnostics()["outbox"]["held"],1)
        self.assertEqual(c.diagnostics()["outbox"]["pending"],0)

    def test_concurrent_clients_drain_one_queue_once(self):
        self.spec["observe"]["limits"]["queue_items"]=128
        self.down=False
        clients=[Client() for _ in range(8)]
        def produce(i):
            with clients[i%8].run("blend",keys={"task":str(i)}) as span:
                self.assertTrue(span.active)
                self.assertTrue(span.receipt("decision",name="ok"))
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(produce,range(24)))
        self.assertTrue(clients[0].flush())
        events=[json.loads(line) for line in self.calls]
        self.assertEqual(len(events),72)
        self.assertEqual(len({r["id"] for r in events}),72)
        for key in {r["run"] for r in events}:
            self.assertEqual([r["op"] for r in events if r["run"]==key],["start","record","end"])

    def test_span_survives_a_briefly_locked_outbox(self):
        self.down=False
        c=Client()
        held,release=threading.Event(),threading.Event()
        def hold():
            with c.journal.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                held.set()
                release.wait(0.6)
        holder=threading.Thread(target=hold)
        holder.start()
        self.addCleanup(holder.join)
        self.assertTrue(held.wait(5))
        with c.run("a") as root:
            self.assertTrue(root.active)
        self.assertNotIn("outbox_unavailable",c.diagnostics())

    def test_limits_keep_old_rows_and_report_pressure(self):
        self.spec["observe"]["limits"]["queue_items"]=1
        c=Client()
        with c.run("a") as root:
            self.assertFalse(root.event("finished",code=2))
        self.assertEqual(c.diagnostics()["outbox_full"],2)
        self.assertEqual(c.diagnostics()["outbox"]["pending"],1)
        self.down=False
        self.assertTrue(c.flush())
        self.assertEqual(json.loads(self.calls[-1])["op"],"start")

    def test_expired_is_held_without_unsafe_replay(self):
        c=Client()
        c.run("a").start()
        with c.journal.connect() as db:
            db.execute("UPDATE queue SET created=0")
        self.down=False
        self.calls.clear()
        self.assertFalse(c.flush())
        self.assertFalse(self.calls)
        self.assertEqual(c.diagnostics()["outbox"]["reasons"],{"outbox_expired":1})

    def test_sensitive_data_and_insecure_paths(self):
        self.spec["observe"]["shapes"]["process"]["fields"]["code"]["share"]="local"
        c=Client()
        with c.run("a") as root:
            self.assertFalse(root.event("finished",code=987654321))
        self.assertNotIn(b"987654321",c.journal.db.read_bytes())
        self.assertEqual(c.diagnostics()["private_field_not_buffered"],1)
        self.root.chmod(0o755)
        self.assertFalse(Client().enabled)
        self.root.chmod(0o700)

if __name__=="__main__":
    unittest.main()
