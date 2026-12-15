"""Synchronous function observers. Recipe selectors traverse plain data only."""

import contextlib
import functools
import inspect
import json
import os
import signal
import threading

from .client import Span, _current, best_effort
from .context import handoff, lineage


def select(data, path):
    """Use a list path for keys containing dots. No attribute access or eval."""
    for part in path.split(".") if isinstance(path, str) else path:
        if isinstance(data, dict):
            data = data[part]
        elif isinstance(data, (tuple, list)) and str(part).isdecimal():
            data = data[int(part)]
        else:
            raise KeyError(part)
    return data


def matches(data, conditions):
    # A known mismatch is a normal filter, even if another optional path
    # is absent. A condition with only missing selectors is indeterminate.
    missing = False
    for key, expected in conditions.items():
        try:
            if select(data, key) != expected:
                return False
        except (KeyError, IndexError):
            missing = True
    return None if missing else True


def unique(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("ambiguous field")
    return result


def extract(text, spec, actor):
    """Only the final block can establish the owner's receipt."""
    if not isinstance(text, str) or len(text) > spec.get("limit", 1_048_576):
        return
    fmt = spec["format"]
    if fmt in ("json", "jsonl"):
        if fmt == "jsonl":
            if not text.strip():
                return
            text = text.rstrip().splitlines()[-1]
        data = json.loads(text, object_pairs_hook=unique)
        if "owner" in spec and select(data, spec["owner"]) != actor:
            return
    elif fmt == "key_value_block":
        head = spec["header"]
        if not head or "{actor}" not in head:
            raise ValueError("declare an owner placeholder")
        prefix = head.split("{actor}", 1)[0]
        if not prefix:
            raise ValueError("declare a header prefix")
        lines = text.rstrip().splitlines()
        index = next(
            (i for i in reversed(range(len(lines))) if lines[i].startswith(prefix)),
            None,
        )
        if index is None or lines[index].rstrip() != head.replace("{actor}", actor):
            return
        body = lines[index + 1 :]
        if body and body[-1].strip() == spec.get("trailer"):
            body.pop()
        pairs = []
        for line in body:
            if not line.strip():
                continue
            key, sep, value = line.partition(spec["separator"])
            if not sep or not key or not all(c.isalnum() or c in "_-" for c in key):
                return
            pairs.append((key, value.strip()))
        data = unique(pairs)
    else:
        raise ValueError("unknown receipt format")
    return {dest: select(data, path) for dest, path in spec["fields"].items()}


def exception_facts(exc):
    facts = {"type": type(exc).__name__}
    if isinstance(exc, KeyboardInterrupt):
        facts["signal"] = "SIGINT"
    if isinstance(exc, SystemExit) and type(exc.code) is int and 128 < exc.code < 256:
        try:
            facts["signal"] = signal.Signals(exc.code - 128).name
        except ValueError:
            pass
    return facts


@best_effort
def call_span(client, name):
    spec = client.rules.get("functions", {}).get(name, {})
    if spec.get("target", "call") == "run":
        return
    parent = _current.get()
    if parent and parent.client is not client:
        parent = None
    return Span(
        client,
        spec.get("actor", name),
        parent=parent,
        stage=spec.get("stage"),
        traceparent=os.getenv("NODRAIL_TRACEPARENT"),
    )


def observer(get_client, name):
    def decorate(fn):
        try:
            signature = inspect.signature(fn)
        except (TypeError, ValueError):
            signature = None

        @contextlib.contextmanager
        def scope(args, kwargs):
            client = get_client()
            if not client.enabled:
                yield None
                return
            span = call_span(client, name)
            with span or contextlib.nullcontext():
                try:
                    yield lambda result: client.lifecycle.notice(
                        name, signature, args, kwargs, result, None, span
                    )
                except BaseException as exc:
                    client.lifecycle.notice(
                        name, signature, args, kwargs, None, exc, span
                    )
                    raise

        @functools.wraps(fn)
        def wrapped(*args, **kwargs):
            with scope(args, kwargs) as complete:
                result = fn(*args, **kwargs)
                if complete:
                    complete(result)
                return result

        @functools.wraps(fn)
        async def async_wrapped(*args, **kwargs):
            with scope(args, kwargs) as complete:
                result = await fn(*args, **kwargs)
                if complete:
                    complete(result)
                return result

        return async_wrapped if inspect.iscoroutinefunction(fn) else wrapped

    return decorate


class Lifecycle:
    """One explicitly bound run per client. Threads use exact attempt IDs."""

    def __init__(self, client):
        self.client = client
        self.lock = threading.Lock()
        self.spans = {}
        self.root_id = None
        self.keys = {}
        self.trace = None

    @best_effort
    def bind(self, profile, directory, attempt, values):
        if not self.client.enabled:
            return
        spec = self.client.rules["runs"][profile]
        with self.lock:
            if not isinstance(attempt, str) or not attempt:
                raise ValueError("invalid root identity")
            if self.spans or self.root_id:
                raise ValueError("use a new client for a new run")
            keys = {k: values[arg] for k, arg in spec.get("keys", {}).items()}
            if "scope" in spec:
                scope = {k: values[k] for k in spec["scope"]}
                requested = os.environ.get(spec.get("requested_env", ""))
                linked = lineage(self.client, directory, scope, requested=requested)
                if linked is None:
                    return
                keys.update(linked)
            if "interval" in spec:
                keys.update(
                    handoff(
                        self.client,
                        spec["interval"],
                        values[spec["identity"]],
                        os.environ.pop(spec["ticket_env"], ""),
                    )
                )
            self.trace = os.environ.get(spec.get("parent_env", "")) or os.getenv(
                "NODRAIL_TRACEPARENT"
            )
            self.keys, self.root_id = keys, attempt
        return self

    def root(self):
        with self.lock:
            return self.spans.get(self.root_id)

    @best_effort
    def notice(self, name, signature, args, kwargs, output, exc, span):
        rules = self.client.rules.get("functions", {}).get(name, {}).get("rules", [])
        if not rules:
            return
        data = {"output": output}
        if signature:
            bound = signature.bind(*args, **kwargs)
            bound.apply_defaults()
            data["args"] = bound.arguments
        if exc is not None:
            data["error"] = exception_facts(exc)
        unresolved = False
        applicable = False
        for rule in rules:
            on = rule.get("on", "return")
            if on not in ("always", "raise" if exc is not None else "return"):
                continue
            applicable = True
            match = matches(data, rule.get("when", {}))
            unresolved |= match is None
            if match:
                if span:
                    self.project(span, rule, data)
                elif not self.root_id:
                    self.client.issue("unbound_callback")
                else:
                    try:
                        self.apply(rule, data)
                    except (KeyError, IndexError, TypeError, ValueError):
                        self.client.issue("callback_identity_missing")
                return
        if unresolved:
            self.client.issue("condition_unresolved")
        elif applicable:
            self.client.issue("filtered", quiet=True)

    def apply(self, rule, data):
        if "start" in rule:
            self.start(rule["start"], data)
            return
        if "end" in rule:
            ident = select(data, rule["end"])
            with self.lock:
                span = self.spans.pop(ident, None)
            if not span:
                self.client.issue("unmatched_end")
                return
            try:
                self.project(span, rule, data)
            finally:
                span.end()
            return
        root = self.root()
        if root:
            self.project(root, rule, data)
        else:
            self.client.issue("missing_parent")

    def project(self, span, rule, data):
        self.record(span, rule, data)
        if "receipt" in rule:
            spec = rule["receipt"]
            try:
                fields = extract(select(data, spec["from"]), spec, span.actor)
            except (KeyError, IndexError, ValueError, TypeError, RecursionError):
                fields = None
            if fields:
                span.receipt(spec["source"], **fields)
            else:
                self.client.issue("receipt_unverified")

    @staticmethod
    @best_effort
    def record(span, rule, data):
        facts = dict(rule.get("constants", {}))
        for key, path in rule.get("fields", {}).items():
            try:
                value = select(data, path)
            except (KeyError, IndexError):
                if key not in facts:
                    span.client.issue("projection_missing")
                    return
            else:
                facts[key] = value
        if "capture" in rule:
            span.capture(rule["capture"], data["output"], **facts)
        elif "event" in rule:
            span.event(rule["event"], **facts)

    def start(self, rule, data):
        ident, actor = select(data, rule["id"]), select(data, rule["actor"])
        if (
            not isinstance(ident, str)
            or not ident
            or not isinstance(actor, str)
            or not actor
        ):
            raise ValueError("missing identity")
        deny = rule.get("deny")
        denied = deny and matches(data, deny["when"])
        with self.lock:
            if ident in self.spans:
                self.client.issue("duplicate_start")
                return
            if ident == self.root_id:
                owner = deny["container"] if denied else actor
                span = self.client.run(
                    owner, keys=self.keys, attempt=ident, traceparent=self.trace
                ).start()
            else:
                parent = self.spans.get(self.root_id)
                if not parent:
                    self.client.issue("missing_parent")
                    return
                span = parent if denied else parent.child(actor, attempt=ident).start()
            if not denied:
                if span.active:
                    self.spans[ident] = span
                return
        try:
            self.record(span, deny, data)
        finally:
            if ident == self.root_id:
                span.end()
