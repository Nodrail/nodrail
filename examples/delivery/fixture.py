"""Fictional workflow inputs. Only the test driver sees the expected answers."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json

# First completed build assessment, build count, confirmed publish, recovery.
# Every case runs with one actor and with delegated actors. No real tickets.
CASES = {
    "clean":        ("clean", 1, True, False),
    "rework":       ("red", 2, True, True),
    "debt":         ("debt", 1, True, False),
    "no_receipt":   ("unknown", 1, False, False),
    "environment":  ("environment", 1, False, False),
    "interrupted":  ("incomplete", 1, False, False),
    "gate_failed":  ("red", 1, False, False),
    "late_review":  ("red", 2, False, False),
    "wrong_build":  ("unknown", 1, False, False),
    "no_publish":   ("clean", 1, False, False),
}
PRIVATE = "PRIVATE_FIXTURE_ONLY_72b"
ROLES = {"build":"dev", "test":"tester", "qa":"qa", "review":"reviewer"}


def workflow(index):
    case = list(CASES)[index % len(CASES)]
    work = f"demo-{index:03d}"
    run = f"run-{index}-{PRIVATE}"
    delegated = (index // 10) % 2
    # Simulate different machine clocks. No sequencing across work by wall time.
    epoch = datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(hours=index % 5 - 2)
    events = []

    def emit(attempt, op, **extra):
        at = (epoch + timedelta(seconds=len(events))).isoformat().replace("+00:00", "Z")
        events.append(dict(id=f"{attempt}.{op}", at=at, run=run, attempt=attempt, op=op, **extra))

    def revision(n):
        return sha256(f"{work}:{n}".encode()).hexdigest()

    def begin(stage, n):
        ident = f"{stage}-{n}"
        actor = ROLES.get(stage, "script") if delegated else ("engineer" if stage in ROLES else "script")
        links = []
        if stage != "build":
            links = [dict(relation="publishes" if stage == "publish" else "checks", target=f"build-{n}")]
        elif n > 1:
            links = [dict(relation="repeats", target=f"build-{n-1}")]
        emit(ident, "start", stage=stage, actor=actor, parent="flow", links=links)

    def finish(stage, n, result, stale=False):
        ident = f"{stage}-{n}"
        if result:
            source = {"gate":"check", "publish":"publication"}.get(stage, "handback")
            emit(ident, "record", source=source,
                 data=dict(result=result, revision=revision(99 if stale else n), note=PRIVATE))
        emit(ident, "end")

    def build(n):
        begin("build", n)
        emit(f"build-{n}", "record", source="assigned",
             data=dict(work=work, number=n, revision=revision(n)))
        events[-1]["id"] += ".assignment"
        if case == "interrupted":
            return
        finish("build", n, "DONE")
        begin("test", n)
        finish("test", n, "DONE")
        # Overlap the three verifiers. Their completion order is arbitrary.
        for stage in ("gate", "qa", "review"):
            begin(stage, n)
        finish("qa", n, "ENV" if case == "environment" else "PASS")
        finish("gate", n, "FAIL" if case == "gate_failed" else "PASS")
        if n == 1 and case == "late_review":
            return
        verdict = {"no_receipt":None, "debt":"SHIP-WITH-DEBT",
                   "rework":"FIX-FIRST", "late_review":None}.get(case, "SHIP")
        finish("review", n, "SHIP" if n == 2 and case == "rework" else verdict,
               stale=case == "wrong_build")

    emit("flow", "start", actor="coordinator")
    build(1)
    if case in ("rework","late_review"):
        build(2)
        if case == "late_review":
            finish("review", 1, "FIX-FIRST")
    if case in ("clean","debt","rework"):
        n = 2 if case == "rework" else 1
        begin("publish", n)
        finish("publish", n, "PUBLISHED")
    if case != "interrupted":
        emit("flow", "end")
    # Repeat a real event ID without changing its content.
    events.append(events[2].copy())
    return work, CASES[case], events


def batch(shard):
    cases = [workflow(i) for i in range(shard * 10, shard * 10 + 10)]
    # Interleave independent workflows that reuse all local attempt names.
    rows = [events[j] for j in range(max(len(e) for _,_,e in cases))
            for _,_,events in cases if j < len(events)]
    return {key:answer for key,answer,_ in cases}, "".join(json.dumps(row)+"\n" for row in rows)
