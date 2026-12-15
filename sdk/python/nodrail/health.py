"""Read local producer ownership and delivery state without opening the recorder."""

from contextlib import closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sqlite3


def digest(*values):
    return hashlib.sha256(
        json.dumps(values, separators=(",", ":")).encode()
    ).hexdigest()


def owner_path(directory, identity):
    return directory / ("owner-" + digest(str(identity)))


def backlog(state):
    db = Path(state) / "python-outbox/pending.sqlite"
    if not db.exists():
        return 0, 0
    try:
        with closing(
            sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2)
        ) as conn:
            return conn.execute(
                "SELECT COUNT(*)-COALESCE(SUM(held),0), COALESCE(SUM(held),0) FROM queue"
            ).fetchone()
    except (OSError, sqlite3.Error):
        return None, None


def activity(state, identity, last, now, stale_after, pending=0):
    """Call only for roots without an end. Silence alone cannot prove abandonment."""
    if identity:
        path = owner_path(Path(state) / "python-outbox", identity)
        try:
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as f:
                try:
                    fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except BlockingIOError:
                    return "active"
                if pending is None:
                    return "unknown"
                return "delivery_pending" if pending else "abandoned"
        except FileNotFoundError:
            pass
        except OSError:
            return "unknown"
    if pending:
        return "delivery_pending"
    if stale_after and now - last >= stale_after:
        return "stale"
    return "unknown"
