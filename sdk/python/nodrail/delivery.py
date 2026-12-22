"""Private, bounded pre-admission journal. Go remains the only OTLP exporter."""

from contextlib import contextmanager, closing
import fcntl
from .health import digest, owner_path
import json
import os
from pathlib import Path
import sqlite3
import stat
import time


def private_directory(path):
    if not path.is_absolute():
        raise ValueError("absolute state directory required")
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = path.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
        raise PermissionError("private state directory required")


def private_file(path):
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    st = os.fstat(fd)
    if (
        not stat.S_ISREG(st.st_mode)
        or st.st_nlink != 1
        or st.st_uid != os.geteuid()
        or st.st_mode & 0o077
    ):
        os.close(fd)
        raise PermissionError("private file required")
    return os.fdopen(fd, "r+b")


class Journal:
    def __init__(self, client):
        base = os.getenv("NODRAIL_STATE_DIR")
        self.base = (
            Path(base)
            if base
            else Path(os.getenv("XDG_STATE_HOME") or Path.home() / ".local/state")
            / "nodrail-observe"
        )
        # Enforce the recorder boundary before even the first durable enqueue.
        workspace = os.getenv("NODRAIL_ROOT")
        if (
            workspace
            and Path(workspace).is_absolute()
            and self.base.resolve().is_relative_to(Path(workspace).resolve())
        ):
            raise PermissionError("state must be outside the workspace")
        self.path = self.base / "python-outbox"
        self.db = self.path / "pending.sqlite"
        self.scope = digest(
            os.path.realpath(client.config),
            client.expected,
            client.recipe_id,
            client.endpoint,
        )
        self.client = client
        limits = client.core.get("limits", {})
        self.items = limits.get("queue_items", 4096)
        self.size = limits.get("queue_bytes", 16 << 20)
        self.ttl = limits.get("ttl_seconds", 86400)
        self.key = client.delivery.get("liveness_key")
        self.variables = [
            v["env"]
            for v in client.core.get("keys", {}).values()
            if v.get("share") == "export"
        ]
        if client.core.get("revision_env"):
            self.variables.append(client.core["revision_env"])
        private_directory(self.base)
        private_directory(self.path)
        with private_file(self.db):
            pass
        with self.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS queue (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, created REAL NOT NULL,
                line TEXT NOT NULL, context TEXT NOT NULL, reason TEXT, held INTEGER DEFAULT 0)""")

    @contextmanager
    def connect(self):
        # Concurrent writers queue here; giving up early loses the span for good.
        with closing(sqlite3.connect(self.db, timeout=5)) as db:
            db.execute("PRAGMA synchronous=FULL")
            with db:
                yield db

    def watch(self, span):
        if self.key and not span.parent and span.keys.get(self.key):
            path = owner_path(self.path, span.keys[self.key])
            handle = private_file(path)
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except Exception:
                handle.close()
                raise
            return handle

    def enqueue(self, line, env):
        context = json.dumps(
            {k: env.get(k, "") for k in self.variables}, sort_keys=True
        )
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            count, size = db.execute(
                "SELECT COUNT(*), COALESCE(SUM(length(line)+length(context)),0) FROM queue"
            ).fetchone()
            if count >= self.items or size + len(line) + len(context) > self.size:
                self.client.issue("outbox_full")
                return None
            return db.execute(
                "INSERT INTO queue(scope,created,line,context) VALUES (?,?,?,?)",
                (self.scope, time.time(), line, context),
            ).lastrowid

    def status(self):
        with self.connect() as db:
            rows = db.execute(
                "SELECT scope,held,reason,COUNT(*) FROM queue GROUP BY scope,held,reason"
            ).fetchall()
        counts = dict(pending=0, held=0, other_scope=0, reasons={})
        for scope, held, reason, n in rows:
            if scope != self.scope:
                counts["other_scope"] += n
                continue
            counts["held" if held else "pending"] += n
            if reason:
                counts["reasons"][reason] = counts["reasons"].get(reason, 0) + n
        return counts

    def drain(self, env, deadline, target=None):
        # Serialize sends, never hold a SQLite transaction over a subprocess.
        # If another drainer owns the lock, this caller has already committed.
        with private_file(self.path / ("send-" + self.scope)) as lock:
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        return
                    time.sleep(0.005)
            while time.monotonic() < deadline:
                with self.connect() as db:
                    row = db.execute(
                        "SELECT seq,created,line,context FROM queue WHERE scope=? AND held=0 ORDER BY seq LIMIT 1",
                        (self.scope,),
                    ).fetchone()
                if not row:
                    return
                seq, created, line, context = row
                if time.time() - created >= self.ttl:
                    reply, reason = None, "outbox_expired"
                    self.client.issue(reason)
                else:
                    reply, reason = self.client._submit(
                        line, {**env, **json.loads(context)}, deadline
                    )
                held = reason in ("outbox_expired", "recorder_rejected")
                with self.connect() as db:
                    if reply:
                        db.execute("DELETE FROM queue WHERE seq=?", (seq,))
                    else:
                        db.execute(
                            "UPDATE queue SET reason=?,held=? WHERE seq=?",
                            (reason, held, seq),
                        )
                if seq == target:
                    return reply or (False if held else None)
                if not reply and not held:
                    return
