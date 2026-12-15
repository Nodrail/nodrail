"""Explicit checkpoint lineage and same-host interval handoff."""

import hashlib
import json
import os
from pathlib import Path
import tempfile
import time
import uuid

from .client import best_effort, uid


@best_effort
def lineage(client, directory, scope, resumed=None, requested=None):
    """Call under the producer's existing exclusive lock."""
    if not client.enabled:
        return
    spec = client.rules["lineage"]
    if resumed is None:
        checkpoint = Path(directory) / spec["checkpoint"]
        resumed = False
        if checkpoint.exists():
            saved = json.loads(checkpoint.read_bytes())
            if any(saved[k] != v for k, v in scope.items()):
                raise ValueError("unrelated checkpoint")
            resumed = bool(saved[spec["resume_field"]])
    path = Path(directory) / "nodrail.json"
    old = json.loads(path.read_bytes()) if path.exists() else {}
    if old and old["scope"] != scope:
        raise ValueError("checkpoint belongs to another scope")
    if requested:
        requested = uuid.UUID(requested).hex
        if requested != old.get("chain"):
            old = {}
    chain = uuid.UUID(old["chain"]).hex if old else requested or uid()
    previous = uuid.UUID(old["invocation"]).hex if old else ""
    current = uid()
    index = 2 if resumed else 1 if previous else 0
    values = (chain, current, previous, spec["labels"][index])
    if len(set(spec["keys"])) != len(values) or len(spec["keys"]) != len(values):
        raise ValueError("expected four distinct lineage keys")
    keys = dict(zip(spec["keys"], values))
    client.env(keys)
    f = tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False)
    try:
        with f:
            json.dump(dict(scope=scope, chain=chain, invocation=current), f)
        os.replace(f.name, path)
    finally:
        Path(f.name).unlink(missing_ok=True)
    return keys


def clock():
    return time.clock_gettime_ns(time.CLOCK_MONOTONIC)


def scope_id():
    return hashlib.sha256(os.environ["NODRAIL_STATE_DIR"].encode()).hexdigest()


@best_effort
def begin(client, profile, identity, value):
    if not client.enabled:
        return
    spec = client.rules["intervals"][profile]
    scope = scope_id()
    keys = {k: "" for k in spec.get("clear", [])}
    keys[spec["identity"]] = identity
    ref = uid()
    keys[spec["key"]] = ref
    start = clock()
    span = client.run(spec["actor"], keys=keys, attempt=ref).start()
    if not span.event(spec["start"], **{spec["category"]: value}):
        span.end()
        return
    return json.dumps([profile, identity, ref, start, scope], separators=(",", ":"))


def restore(client, token, profile, expected=None):
    name, identity, ref, start, scope = json.loads(token)
    if (
        name != profile
        or scope != scope_id()
        or type(start) is not int
        or not 0 < start <= clock()
        or uuid.UUID(ref).hex != ref
        or not isinstance(identity, str)
        or expected is not None
        and identity != expected
    ):
        raise ValueError("invalid or stale interval")
    spec = client.rules["intervals"][profile]
    keys = {k: "" for k in spec.get("clear", [])}
    keys.update({spec["identity"]: identity, spec["key"]: ref})
    span = client.run(spec["actor"], keys=keys, attempt=ref)
    span.started = span.active = True
    return span, spec, start


@best_effort
def annotate(client, profile, token, name, **facts):
    if token and client.enabled:
        span, _, _ = restore(client, token, profile)
        return span.event(name, **facts)


@best_effort
def finish(client, profile, token, value, *, expected=None):
    if not token or not client.enabled:
        return
    span, spec, start = restore(client, token, profile, expected)
    facts = {spec["category"]: value, spec["duration"]: (clock() - start) // 1_000_000}
    recorded = span.event(spec["end"], **facts)
    ended = span.end()
    if recorded and ended:
        return {spec["key"]: span.id}


def handoff(client, profile, identity, token):
    """Bind the producer's verified identity even for a direct, untimed launch."""
    spec = client.rules["intervals"][profile]
    keys = {spec["identity"]: identity, spec["key"]: ""}
    keys.update(
        finish(client, profile, token, spec["handoff"], expected=identity) or {}
    )
    return keys
