"""Small synchronous adapter to the local recorder. No ledger or exporter."""

import contextvars
import collections
import functools
import json
import math
import os
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timezone

_current = contextvars.ContextVar("nodrail_current", default=None)
_execute = subprocess.run  # keep recorder subprocesses out of instrumentation


def uid():
    return uuid.uuid4().hex


def warn(reason):
    # Never include arguments, payloads, response bodies or exception messages.
    try:
        print("nodrail: incomplete observation (" + reason + ")", file=sys.stderr)
    except Exception:
        # A closed stderr must never fail the observed workload.
        return


def best_effort(fn):
    @functools.wraps(fn)
    def wrapped(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except Exception:
            from .observe import Lifecycle

            first = args[0] if args else None
            client = (
                first
                if isinstance(first, Client)
                else (first.client if isinstance(first, (Span, Lifecycle)) else None)
            )
            if client is None:
                warn("instrumentation_error")
            else:
                client.issue("invalid_observation")

    return wrapped


def load(path, binary):
    # Validate expanded JSON too. Never silently run an older or partial schema.
    for attempt in range(3):
        try:
            result = _execute(
                [binary, "config", "expand", "--sdk", "--config", str(path)],
                capture_output=True,
                timeout=1,
                check=True,
            )
            return json.loads(result.stdout)
        except (OSError, subprocess.TimeoutExpired):
            if attempt == 2:
                raise
            time.sleep(0.03)


class Client:
    def __init__(self, recipe=None, enabled=True):
        from .observe import Lifecycle

        self.lifecycle = Lifecycle(self)
        self._issues = collections.Counter()
        self._lock = threading.Lock()
        self.enabled = False
        self.journal = None
        self.rules = {}
        self.keys = {}
        if enabled:
            try:
                self._configure(
                    recipe or os.getenv("NODRAIL_RECIPE") or os.getenv("NODRAIL_CONFIG")
                )
            except (OSError, subprocess.TimeoutExpired):
                self.issue("recorder_unavailable")
            except Exception:
                self.issue("recipe_invalid_or_incompatible")

    def issue(self, reason, *, quiet=False):
        # Fixed reason codes only. Count every occurrence, warn once per client.
        with self._lock:
            self._issues[reason] += 1
            first = self._issues[reason] == 1
        if first and not quiet:
            if reason == "recipe_invalid_or_incompatible":
                warn(
                    "recipe_invalid_or_incompatible, run nodrail validate --config FILE with a matching binary"
                )
            elif reason == "recipe_changed":
                warn(
                    "recipe_changed, drain the previous configuration and initialize a new client"
                )
            elif reason == "state_unavailable":
                warn(
                    "state_unavailable, check lock contention or use a private 0700 state directory outside the workspace"
                )
            elif reason == "endpoint_unavailable":
                warn(
                    "endpoint_unavailable, set the receiver variable shown by nodrail explain"
                )
            else:
                warn(reason)

    def diagnostics(self):
        with self._lock:
            result = dict(self._issues)
        with self.lifecycle.lock:
            result["open_callbacks"] = len(self.lifecycle.spans)
        if self.journal:
            try:
                result["outbox"] = self.journal.status()
            except Exception:
                result["outbox"] = {"unavailable": True}
        return result

    def _configure(self, recipe):
        self.binary = os.environ["NODRAIL_BIN"]
        if not os.path.isabs(self.binary) or not os.path.isabs(recipe):
            raise ValueError("use absolute paths")
        self.config = os.environ.get("NODRAIL_CONFIG") or str(recipe)
        if not os.path.isabs(self.config):
            raise ValueError("use absolute paths")
        snapshot = load(recipe, self.binary)
        cfg = snapshot["recipe"]
        self.core = cfg["observe"]
        mode = (
            "full"
            if os.path.realpath(self.config) == os.path.realpath(recipe)
            else "engine"
        )
        self.expected = mode + "." + snapshot[mode]
        self.recipe_id = snapshot["full"]
        self.endpoint_env = self.core["exporter"]["endpoint_env"]
        self.endpoint = os.environ.get(self.endpoint_env)
        self.rules = cfg.get("python", {})
        self.keys = {k: spec["env"] for k, spec in self.core.get("keys", {}).items()}
        self.delivery = self.rules.get("delivery", {})
        self.timeout = self.delivery.get("timeout_ms", 1000) / 1000
        self.attempts = self.delivery.get("attempts", 3)
        self.delay = self.delivery.get("retry_ms", 30) / 1000
        self.state = os.getenv("NODRAIL_STATE_DIR")
        if self.delivery.get("mode") == "durable":
            from .delivery import Journal

            try:
                self.journal = Journal(self)
            except Exception:
                self.issue("outbox_unavailable")
                return
        self.enabled = True

    def env(self, keys):
        return {self.keys[k]: str(v) for k, v in keys.items()}

    def run(self, actor, *, keys=None, traceparent=None, attempt=None):
        return Span(self, actor, keys=keys, traceparent=traceparent, attempt=attempt)

    def observe(self, name):
        from .observe import observer

        return observer(lambda: self, name)

    def bind(self, profile, directory, attempt, /, **values):
        if self.lifecycle.bind(profile, directory, attempt, values):
            return self

    def event(self, name, /, **facts):
        root = self.lifecycle.root()
        if root:
            return root.event(name, **facts)
        if self.enabled:
            self.issue("missing_parent")

    def _environment(self, keys):
        env = dict(os.environ, **self.env(keys))
        if (
            env.get(self.endpoint_env) != self.endpoint
            or env.get("NODRAIL_STATE_DIR") != self.state
        ):
            self.issue("destination_changed")
            return
        env.update(NODRAIL_CONFIG=self.config, NODRAIL_SDK_EXPECTED=self.expected)
        return env

    def _submit(self, line, env, deadline):
        reason = "recorder_unavailable"
        for attempt in range(self.attempts):
            if attempt:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(self.delay * attempt, remaining))
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                p = _execute(
                    [self.binary, "record"],
                    env=env,
                    input=line,
                    text=True,
                    capture_output=True,
                    timeout=min(remaining, self.timeout),
                )
                if p.returncode == 3:
                    reason = (
                        "queue_full"
                        if "queue_full" in p.stdout + p.stderr
                        else "state_unavailable"
                    )
                elif p.returncode and p.stderr.strip().splitlines()[:1] == [
                    "recipe_changed"
                ]:
                    reason = "recipe_changed"
                elif p.returncode and p.stderr.strip().splitlines()[:1] == ["endpoint"]:
                    reason = "endpoint_unavailable"
                else:
                    reply = json.loads(p.stdout)
                    if (
                        not p.returncode
                        and isinstance(reply, dict)
                        and reply.get("status") in ("accepted", "duplicate")
                    ):
                        return reply, None
                    reason = (
                        "recorder_rejected"
                        if isinstance(reply, dict) and reply.get("status") == "rejected"
                        else "invalid_ack"
                    )
            except subprocess.TimeoutExpired:
                reason = "recorder_timeout"
            except (OSError, subprocess.SubprocessError):
                reason = "recorder_unavailable"
            except (ValueError, RecursionError):
                reason = "recorder_rejected" if p.returncode == 2 else "invalid_ack"
            self.issue(reason)
            if reason in (
                "recipe_changed",
                "endpoint_unavailable",
                "recorder_rejected",
            ):
                break
        return None, reason

    def flush(self, timeout=5):
        """Retry the SDK journal. Go delivery to the collector is a separate step."""
        if not self.enabled:
            return False
        if not self.journal:
            return True
        try:
            env = self._environment({})
            if not env:
                return False
            self.journal.drain(env, time.monotonic() + timeout)
            state = self.journal.status()
            return not state["pending"] and not state["held"]
        except Exception:
            self.issue("outbox_unavailable")
            return False

    def send(self, span, row):
        if not self.enabled:
            return
        try:
            stamp = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            line = (
                json.dumps(
                    dict(row, run=span.run_id, attempt=span.id, id=uid(), at=stamp),
                    allow_nan=False,
                )
                + "\n"
            )
            env = self._environment(span.keys)
            if not env:
                return
            deadline = time.monotonic() + self.timeout
            if not self.journal:
                return self._submit(line, env, deadline)[0]
            if "data" in row:
                shape = self.core["sources"][row["source"]]["shape"]
                fields = self.core["shapes"][shape]["fields"]
                if any(fields[k].get("share") != "export" for k in row["data"]):
                    self.issue("private_field_not_buffered")
                    return
            seq = self.journal.enqueue(line, env)
            if seq is None:
                return
            try:
                reply = self.journal.drain(env, deadline, seq)
            except Exception:
                self.issue("outbox_unavailable")
                reply = None
            if reply is None:
                self.issue("buffered", quiet=True)
                return {"status": "queued"}
            return reply or None
        except Exception:
            self.issue("outbox_unavailable" if self.journal else "recorder_rejected")


class Span:
    def __init__(
        self,
        client,
        actor,
        *,
        keys=None,
        parent=None,
        stage=None,
        traceparent=None,
        attempt=None,
    ):
        self.client, self.actor = client, actor
        self.parent, self.stage_name = parent, stage
        self.traceparent = traceparent
        self.keys = dict(parent.keys if parent else keys or {})
        self.id = attempt or uid()
        self.run_id = parent.run_id if parent else self.id
        self.active = self.started = False
        self.trace = None
        self.owner = None

    def start(self):
        if self.started:
            return self
        self.started = True
        row = dict(op="start", actor=self.actor)
        if self.parent:
            if not self.parent.active:
                return self
            row["parent"] = self.parent.id
        elif self.traceparent:
            row["traceparent"] = self.traceparent
        if self.stage_name:
            row["stage"] = self.stage_name
        if self.client.journal:
            try:
                self.owner = self.client.journal.watch(self)
            except OSError:
                self.client.issue("liveness_unavailable")
        reply = self.client.send(self, row)
        if reply:
            self.active = True
            self.trace = reply.get("traceparent")
        elif self.owner:
            self.owner.close()
            self.owner = None
        return self

    def child(self, actor, *, stage=None, attempt=None):
        return Span(self.client, actor, parent=self, stage=stage, attempt=attempt)

    def child_env(self):
        env = os.environ.copy()
        if self.active:
            env.update(self.client.env(self.keys))
            if self.trace:
                env["NODRAIL_TRACEPARENT"] = self.trace
        return env

    def __enter__(self):
        self.start()
        self.token = _current.set(self)
        return self

    def __exit__(self, *exc):
        _current.reset(self.token)
        self.end()

    def end(self):
        if self.active:
            self.active = False
            try:
                reply = self.client.send(self, dict(op="end"))
                if not self.parent and reply and reply["status"] == "queued":
                    self.client.flush(self.client.timeout)
                if (
                    self.owner
                    and reply
                    and reply["status"] in ("accepted", "duplicate")
                ):
                    from .health import owner_path

                    p = owner_path(
                        self.client.journal.path, self.keys[self.client.journal.key]
                    )
                    try:
                        p.unlink()
                    except OSError:
                        self.client.issue("liveness_unavailable")
                return reply
            finally:
                if self.owner:
                    self.owner.close()
                    self.owner = None

    @best_effort
    def _record(self, kind, name, facts):
        if not self.active:
            if self.client.enabled:
                self.client.issue("inactive_span")
            return
        core = self.client.core
        binding = self.client.rules.get("bindings", {}).get(name, {})
        source = binding.get("source", name)
        spec = core["sources"][source]
        if spec["class"] != kind:
            raise ValueError("wrong class")
        fields = core["shapes"][spec["shape"]]["fields"]
        data = {}
        for key, value in facts.items():
            dest = binding.get("fields", {}).get(key, key)
            if dest not in fields or dest in data:
                raise ValueError("unknown or duplicate field")
            labels = binding.get("labels", {}).get(key)
            if labels:
                value = labels[value]
            if type(value) not in (str, bool, int, float):
                raise ValueError("project a scalar field explicitly")
            if "values" in fields[dest] and value not in fields[dest]["values"]:
                raise ValueError("undeclared category")
            data[dest] = value
        return self.client.send(self, dict(op="record", source=source, data=data))

    def event(self, name, /, **facts):
        return self._record("event", name, facts)

    def receipt(self, name, /, **facts):
        return self._record("receipt", name, facts)

    @best_effort
    def capture(self, name, result, /, **facts):
        """Project just the declared numeric fields of a parsed response."""
        if not self.active:
            return
        binding = self.client.rules["bindings"][name]
        for field, rule in binding["extract"].items():
            value = result
            for key in rule["path"]:
                value = value.get(key) if isinstance(value, dict) else None
            valid = (
                type(value) in (float, int)
                and abs(value) < 2**53
                and math.isfinite(value)
                and value >= rule.get("min", -math.inf)
            )
            if valid:
                facts[field] = value
            else:
                self.client.issue("measurement_missing", quiet="present" in rule)
            if "present" in rule:
                facts[rule["present"]] = valid
        return self.event(name, **facts)
