package engine

import (
	"testing"
	"time"

	"nodrail.local/observe/internal/model"
)

func TestReplayWindowActiveEvictionKeepsQueuedRecordsAndMetricPayloads(t *testing.T) {
	s, clock := testStore(t)
	s.cfg.Limits.ActiveItems = 1
	start := model.Observation{Adapter: "script", Run: "r", Attempt: "stable", ID: "start", Op: "attempt.start", At: *clock, Observed: *clock}
	first, err := s.Admit(start)
	if err != nil || first.Status != "accepted" {
		t.Fatalf("start: %+v %v", first, err)
	}
	record := model.Observation{Adapter: "script", Run: "r", Attempt: "stable", ID: "record", Op: "record", Source: "report", Class: "receipt", At: *clock, Observed: *clock, Data: map[string]any{"decision": "ready", "issues": int64(7)}}
	if ack, err := s.Admit(record); err != nil || ack.Status != "accepted" {
		t.Fatalf("record: %+v %v", ack, err)
	}
	before := pending(t, s)
	*clock = clock.Add(time.Second)
	other := start
	other.Run, other.Attempt, other.ID = "other", "other", "other-start"
	if ack, err := s.Admit(other); err != nil || ack.Status != "accepted" {
		t.Fatalf("evictor: %+v %v", ack, err)
	}
	// An ID retry after its interval was evicted must remain a duplicate; it
	// must not recreate state or append replacement payloads.
	again, err := s.Admit(start)
	if err != nil || again.Status != "duplicate" || again.Event != first.Event {
		t.Fatalf("stable retry: %+v %v", again, err)
	}
	after := pending(t, s)
	if len(after) != len(before)+1 {
		t.Fatalf("queue grew unexpectedly: before=%d after=%d", len(before), len(after))
	}
	for i := range before {
		if before[i].ID != after[i].ID || string(before[i].Payload) != string(after[i].Payload) {
			t.Fatalf("queued payload %d changed during eviction/retry", i)
		}
	}
	if len(after) != 4 || after[0].Signal != "logs" || after[1].Signal != "logs" || after[2].Signal != "metrics" || after[3].Signal != "logs" {
		t.Fatal("expected start, record, metric and second start")
	}
}

func TestReplayWindowOutOfOrderRetryAfterEviction(t *testing.T) {
	s, clock := testStore(t)
	s.cfg.Limits.ActiveItems = 1
	base := model.Observation{Adapter: "script", Run: "r", Attempt: "same", Op: "attempt.start", At: *clock, Observed: *clock}
	base.ID = "one"
	first, err := s.Admit(base)
	if err != nil || first.Status != "accepted" {
		t.Fatalf("first start: %+v %v", first, err)
	}
	*clock = clock.Add(time.Second)
	newer := base
	newer.Run, newer.ID, newer.Attempt = "another-run", "two", "other"
	if ack, err := s.Admit(newer); err != nil || ack.Status != "accepted" {
		t.Fatalf("second start: %+v %v", ack, err)
	}
	// A stale retry arrives after a newer stable ID forced its interval out.
	old, err := s.Admit(base)
	if err != nil || old.Status != "duplicate" || old.Event != first.Event {
		t.Fatalf("out-of-order retry: %+v %v", old, err)
	}
	if got := len(pending(t, s)); got != 2 {
		t.Fatalf("retry emitted extra signals; queue has %d batches", got)
	}
}

func TestReplayWindowPendingMetricSurvivesHistoryPressure(t *testing.T) {
	s, clock := testStore(t)
	s.cfg.Limits.ActiveItems = 1
	o := model.Observation{Adapter: "script", Run: "r", Attempt: "same", Op: "record", Source: "report", Class: "receipt", ID: "first", At: *clock, Observed: *clock, Data: map[string]any{"decision": "ready", "issues": int64(7)}}
	first, err := s.Admit(o)
	if err != nil || first.Status != "accepted" {
		t.Fatal(first, err)
	}
	// Simulate logs draining while the metrics endpoint remains down.
	if err := s.transaction(false, func(d *state, _ time.Time) (bool, error) { d.Queue = d.Queue[1:]; return true, nil }); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"two", "three", "four", "five", "six"} {
		*clock = clock.Add(time.Second)
		next := o
		next.ID = id
		if a, err := s.Admit(next); err != nil || a.Status != "accepted" {
			t.Fatal(a, err)
		}
	}
	before := pending(t, s)
	retry, err := s.Admit(o)
	after := pending(t, s)
	t.Logf("retry=%s queue=%d -> %d", retry.Status, len(before), len(after))
	if err != nil || retry.Status != "duplicate" || retry.Event != first.Event || len(before) != len(after) {
		t.Errorf("replayed pending metric: %+v %v", retry, err)
	}
	o.Data["issues"] = int64(8)
	if a, err := s.Admit(o); err != nil || a.Code != "duplicate_id_conflict" {
		t.Errorf("changed retry: %+v %v", a, err)
	}
	// A sender's claim may cross the retention cutoff. Preserve the
	// identity until that claim is released, then allow cleanup.
	o.Data["issues"] = int64(7)
	*clock = o.At.Add(time.Duration(s.cfg.Limits.TTLSeconds-1) * time.Second)
	if err := s.transaction(false, func(d *state, now time.Time) (bool, error) {
		d.Queue[0].Lease = now.Add(5 * time.Second)
		return true, nil
	}); err != nil {
		t.Fatal(err)
	}
	*clock = clock.Add(2 * time.Second)
	if a, err := s.Admit(o); err != nil || a.Status != "duplicate" {
		t.Fatalf("in-flight retry: %+v %v", a, err)
	}
	*clock = clock.Add(10 * time.Second)
	if err := s.transaction(false, func(d *state, _ time.Time) (bool, error) {
		if len(d.Queue) != 0 || len(d.Seen) != 0 {
			t.Errorf("retained expired queue=%d identities=%d", len(d.Queue), len(d.Seen))
		}
		return false, nil
	}); err != nil {
		t.Fatal(err)
	}
}
