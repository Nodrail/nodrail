"""Opt-in instrumentation. Importing the package changes no host behavior."""

import contextlib
import functools
import json
import os
import subprocess
import threading

from .client import Client, Span, _current, best_effort
from .context import annotate, begin, finish, handoff, lineage
from .observe import observer

__all__ = [
    "Client",
    "Span",
    "annotate",
    "begin",
    "finish",
    "handoff",
    "lineage",
    "observe",
    "instrument",
    "uninstrument",
    "run",
    "stage",
    "event",
    "receipt",
]

_default = Client(enabled=False)
_lock = threading.Lock()
_original = None
_installed = None


def observe(name):
    """Resolve the installed client at call time, including for module-level decorators."""
    return observer(lambda: _default, name)


def instrument(recipe=None, *, enabled=True):
    global _default, _original, _installed
    client = Client(recipe, enabled)
    with _lock:
        if client.enabled and client.rules.get("commands") and _original is None:
            _original = subprocess.run
            _installed = _wrapper(_original)
            subprocess.run = _installed
        _default = client
    return client


def uninstrument():
    global _original, _default, _installed
    with _lock:
        if _original is not None and subprocess.run is _installed:
            subprocess.run = _original
            _original = None
            _installed = None
        _default = Client(enabled=False)


def run(actor, /, **keys):
    return _default.run(actor, keys=keys, traceparent=os.getenv("NODRAIL_TRACEPARENT"))


@contextlib.contextmanager
def stage(name, *, actor=None):
    parent = _current.get()
    with Span(
        parent.client if parent else _default, actor or name, parent=parent, stage=name
    ) as span:
        yield span


def event(name, /, **facts):
    span = _current.get()
    if span:
        return span.event(name, **facts)
    if _default.enabled:
        _default.issue("inactive_span")


def receipt(name, /, **facts):
    span = _current.get()
    if span:
        return span.receipt(name, **facts)
    if _default.enabled:
        _default.issue("inactive_span")


@best_effort
def _match(args, kwargs):
    argv = args[0] if args else kwargs.get("args")
    if (
        not isinstance(argv, (list, tuple))
        or not argv
        or kwargs.get("shell")
        or kwargs.get("executable") is not None
    ):
        return
    parent = _current.get()
    client = parent.client if parent else _default
    if not client.enabled:
        return
    for rule in client.rules.get("commands", []):
        if os.fsdecode(argv[0]) != rule["executable"]:
            continue
        if not all(arg in argv for arg in rule.get("requires", [])):
            continue
        actor = rule["actor"]
        flag = rule.get("actor_argument")
        if flag and flag in argv:
            # Only literal configured labels may become actors.
            actor = rule["actors"].get(argv[argv.index(flag) + 1], actor)
        span = Span(
            client, actor, parent=parent, traceparent=os.getenv("NODRAIL_TRACEPARENT")
        )
        return span.start(), rule


@best_effort
def _complete(span, rule, output, code):
    try:
        if "capture" in rule:
            data = None
            if output and len(output) <= rule.get("max_output", 1048576):
                try:
                    data = json.loads(output)
                except (ValueError, RecursionError):
                    pass
            span.capture(rule["capture"], data, **rule.get("facts", {}))
        if "exit" in rule and code is not None:
            span.event(rule["exit"], **{rule["exit_field"]: code})
    finally:
        span.end()


def _wrapper(original):
    @functools.wraps(original)
    def observed(*args, **kwargs):
        match = _match(args, kwargs)
        if not match:
            return original(*args, **kwargs)
        span, rule = match
        output = code = None
        try:
            result = original(*args, **kwargs)
            output, code = result.stdout, result.returncode
            return result
        except subprocess.CalledProcessError as exc:
            output, code = exc.stdout, exc.returncode
            raise
        finally:
            _complete(span, rule, output, code)

    return observed
