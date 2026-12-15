"""An example customer-side reader. Input is only the collector's OTLP JSON."""
from collections import Counter, defaultdict
import json
import random


def values(pairs):
    return {p["key"]: next(iter(p["value"].values())) for p in pairs}


def records(path, signal, item):
    with path.open() as stream:
        for line in stream:
            for resource in json.loads(line)["resource"+signal]:
                for scope in resource["scope"+signal]:
                    yield from scope[item]


def classify(evidence):
    # This choice belongs to the team. No verdict is implied by a closed span.
    if "ENV" in evidence.values():
        return "environment"
    if any(v in ("FAIL","FIX-FIRST") for v in evidence.values()):
        return "red"
    if evidence.get("qa") == evidence.get("gate") == "PASS":
        return {"SHIP":"clean", "SHIP-WITH-DEBT":"debt"}.get(evidence.get("review"),"unknown")
    return "unknown"


def reconstruct(logs, spans):
    # De-duplicate at the receiver even if the whole request arrived twice.
    unique = {}
    for log in logs:
        key = values(log["attributes"])["nodrail.event.id"]
        if unique.setdefault(key, log) != log:
            raise ValueError("conflicting duplicate event")
    attempts = defaultdict(dict)
    for event in unique.values():
        attrs = values(event["attributes"])
        if "nodrail.stage" not in attrs:
            continue
        key = event["traceId"], event["spanId"]
        entry = attempts[key]
        kind = attrs.get("nodrail.source") or event["eventName"]
        if kind in entry:
            raise ValueError("ambiguous observation for a stage")
        entry[kind] = event
    completed = {(s["traceId"],s["spanId"]):s for s in spans}
    builds = defaultdict(dict)
    results = defaultdict(dict)
    first_signal = {}
    for key, entry in attempts.items():
        start = entry.get("nodrail.attempt.start")
        if not start:
            continue
        a = values(start["attributes"])
        stage = a["nodrail.stage"]
        def body(source):
            return values(entry.get(source,{}).get("body",{}).get("kvlistValue",{}).get("values",[]))
        finished = key in completed and "nodrail.attempt.end" in entry
        if stage == "build":
            identity = body("assigned")
            if not identity:
                continue
            revision = identity["revision"]
            claim = body("handback")
            ready = finished and claim.get("result") == "DONE" and claim.get("revision") == revision
            ref = key[0], a["nodrail.attempt"], revision
            group = builds[identity["work"]]
            number = int(identity["number"])
            if number in group:
                raise ValueError("two builds claim the same attempt number")
            group[number] = ref, ready, finished
            continue
        if not finished or stage not in ("qa","review","gate","publish"):
            continue
        relation = "publishes" if stage == "publish" else "checks"
        if a.get("nodrail.link.0.relation") != relation or a.get("nodrail.link.0.state") != "resolved":
            continue
        source = {"gate":"check","publish":"publication"}.get(stage,"handback")
        decision = body(source)
        if not decision:
            continue
        ref = key[0], a["nodrail.link.0.target"], decision["revision"]
        if stage in results[ref]:
            raise ValueError("ambiguous verifier, declare how to select a retry")
        results[ref][stage] = decision["result"]
        if stage != "publish":
            at = int(entry["nodrail.attempt.end"]["timeUnixNano"])
            if ref not in first_signal or first_signal[ref][0] > at:
                first_signal[ref] = at, decision["result"]

    report = {}
    for work, versions in builds.items():
        if 1 not in versions:
            raise ValueError("missing first build")
        first, ready, finished = versions[1]
        quality = classify(results[first]) if ready else ("unknown" if finished else "incomplete")
        published = [n for n,(ref,done,_) in versions.items()
                     if done and results[ref].get("publish") == "PUBLISHED"]
        recovered = quality == "red" and any(n>1 and classify(results[versions[n][0]])=="clean"
                                             for n in published)
        report[work] = (quality,len(versions),bool(published),recovered)
    # A comparison for this fixture only. Do not equate the earliest positive
    # verifier with a clean build or successful publication.
    early = Counter(first_signal.get(group[1][0], (None,"missing"))[1] for group in builds.values())
    return report, early


def verify(out, expected):
    logs = list(records(out/"logs.jsonl","Logs","logRecords"))
    spans = list(records(out/"traces.jsonl","Spans","spans"))
    metrics = list(records(out/"metrics.jsonl","Metrics","metrics"))
    points = Counter()
    for metric in metrics:
        assert metric["name"] == "delivery.checks"
        for point in metric["sum"]["dataPoints"]:
            points[values(point["attributes"])["result"]] += point["asDouble"]
    assert points == {"PASS":100, "FAIL":10}, points
    assert len({l["traceId"] for l in logs}) == 100
    assert (len(logs),len(spans)) == (2040,670)
    assert len({values(l["attributes"])["nodrail.event.id"] for l in logs}) == len(logs)
    report, early = reconstruct(logs, spans)
    diff = {k:(expected.get(k),report.get(k)) for k in expected.keys()|report.keys()
            if report.get(k)!=expected.get(k)}
    assert not diff, list(diff.items())[:4]
    # Simulate redelivery and arbitrary read order in the customer's query.
    rng = random.Random(100)
    replayed = logs + logs[::7]
    rng.shuffle(replayed)
    rng.shuffle(spans)
    assert reconstruct(replayed,spans) == (report, early)
    assert early == {"PASS":80, "ENV":10, "missing":10}
    # Check what the reader does if the collector is missing one category
    # of data. A verdict alone cannot stand in for a check or publication.
    def omit(rows, field, value):
        return [r for r in rows if values(r["attributes"]).get("nodrail."+field) != value]
    without_check,_ = reconstruct(omit(logs,"source","check"), spans)
    assert len(without_check)==100 and not any(r[0] in ("clean","debt") for r in without_check.values())
    without_review,_ = reconstruct(logs, omit(spans,"stage","review"))
    assert len(without_review)==100 and not any(r[0] in ("clean","debt") for r in without_review.values())
    without_publish,_ = reconstruct(omit(logs,"source","publication"),spans)
    assert len(without_publish)==100 and not any(r[2] for r in without_publish.values())
    without_assigned,_ = reconstruct(omit(logs,"source","assigned"), spans)
    assert not without_assigned  # the consumer needs an independent list of expected work
    print(f"{len(report)} issues, {len(logs)} logs, {len(spans)} spans, {sum(points.values()):g} gate samples")
    print("first observed verifier",dict(early))
    print("first build",dict(Counter(row[0] for row in report.values())))
    print("build starts, published, recovered",*(sum(row[i] for row in report.values()) for i in (1,2,3)))
    print("all issue outcomes matched, including shuffled and duplicated logs")
    print("Omitting checks or review spans yielded zero clean builds.")
    print("Omitting publication evidence yielded zero confirmed publications.")
