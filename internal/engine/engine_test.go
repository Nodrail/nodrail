package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	logs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	metrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	traces "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"golang.org/x/sys/unix"
	"google.golang.org/protobuf/proto"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/hosts"
	"nodrail.local/observe/internal/input"
	"nodrail.local/observe/internal/model"
)

func testStore(t *testing.T) (*Store, *time.Time) {
	t.Helper()
	path := "../../testdata/nodrail.yaml"
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	endpoint, _ := url.Parse("http://127.0.0.1:12345")
	store, err := Open(cfg, path, filepath.Join(t.TempDir(), "state"), "test", endpoint)
	if err != nil {
		t.Fatal(err)
	}
	clock := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	store.now = func() time.Time { return clock }
	store.random = rand.NewChaCha8([32]byte{1})
	return store, &clock
}

func pending(t *testing.T, store *Store) []batch {
	t.Helper()
	var result []batch
	if err := store.transaction(false, func(d *state, _ time.Time) (bool, error) { result = d.Queue; return false, nil }); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestNativeFixtureClockAndAncestry(t *testing.T) {
	for _, adapter := range []string{"codex", "claude-code"} {
		t.Run(adapter, func(t *testing.T) {
			s, clock := testStore(t)
			root := t.TempDir()
			raw, err := os.ReadFile("../../testdata/" + adapter + ".jsonl")
			if err != nil {
				t.Fatal(err)
			}
			start := *clock
			offsets := []time.Duration{0, 100, 150, 200, 400, 450, 500}
			for i, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
				*clock = start.Add(offsets[i] * time.Millisecond)
				payload := map[string]any{}
				if err := json.Unmarshal([]byte(line), &payload); err != nil {
					t.Fatal(err)
				}
				payload["cwd"] = root
				raw, _ := json.Marshal(payload)
				o, ok := hosts.Decode(adapter, root, raw, s.cfg, *clock)
				if !ok {
					t.Fatalf("event %d disabled", i)
				}
				ack, err := s.Admit(o)
				if err != nil || ack.Status != "accepted" {
					t.Fatalf("admit %d: %v %v", i, ack, err)
				}
			}
			totals := map[string]int{}
			spanIDs := map[string]string{}
			parentIDs := map[string]string{}
			for _, b := range pending(t, s) {
				switch b.Signal {
				case "logs":
					request := new(logs.ExportLogsServiceRequest)
					if err := proto.Unmarshal(b.Payload, request); err != nil {
						t.Fatal(err)
					}
					for _, r := range request.ResourceLogs[0].ScopeLogs[0].LogRecords {
						totals[r.EventName]++
					}
				case "traces":
					request := new(traces.ExportTraceServiceRequest)
					if err := proto.Unmarshal(b.Payload, request); err != nil {
						t.Fatal(err)
					}
					span := request.ResourceSpans[0].ScopeSpans[0].Spans[0]
					spanIDs[span.Name], parentIDs[span.Name] = string(span.SpanId), string(span.ParentSpanId)
					if span.Name == "nodrail.attempt" && span.EndTimeUnixNano-span.StartTimeUnixNano != 300_000_000 {
						t.Fatal("wrong child duration")
					}
				case "metrics":
					request := new(metrics.ExportMetricsServiceRequest)
					if err := proto.Unmarshal(b.Payload, request); err != nil {
						t.Fatal(err)
					}
					for _, m := range request.ResourceMetrics[0].ScopeMetrics[0].Metrics {
						if m.Name != "sample.elapsed" {
							continue
						}
						p := m.GetHistogram().DataPoints[0]
						if p.GetSum() != 300 || p.GetCount() != 1 || fmt.Sprint(p.BucketCounts) != "[0 1 0 0]" {
							t.Fatal("wrong child histogram")
						}
						totals[m.Name]++
					}
				}
			}
			if len(totals) != 9 || totals["nodrail.record"] != 1 || totals["sample.elapsed"] != 1 || len(spanIDs) != 3 {
				t.Fatalf("unexpected signals: %v, %v", totals, spanIDs)
			}
			if parentIDs["nodrail.attempt"] != spanIDs["nodrail.session"] {
				t.Fatal("attempt does not belong to session")
			}
			want := "nodrail.session"
			if adapter == "claude-code" {
				want = "nodrail.attempt"
			}
			if parentIDs["nodrail.tool"] != spanIDs[want] {
				t.Fatalf("expected tool parent %s", want)
			}
		})
	}
}

func TestMismatchedToolAndOutOfOrderEnd(t *testing.T) {
	s, clock := testStore(t)
	events := []model.Observation{
		{Adapter: "codex", Run: "session", Op: "session.start"},
		{Adapter: "codex", Run: "session", Op: "tool.start", Tool: "call", Turn: "turn1"},
		{Adapter: "codex", Run: "session", Op: "tool.end", Tool: "call", Turn: "turn2"},
		{Adapter: "codex", Run: "other", Op: "tool.end", Tool: "call", Turn: "turn1"},
		{Adapter: "codex", Run: "session", Op: "tool.end", Tool: "call", Turn: "turn1"},
		{Adapter: "script", Run: "script", Attempt: "actor", Actor: "maker", Op: "attempt.start"},
		{Adapter: "script", Run: "script", Attempt: "actor", Op: "attempt.end"},
	}
	for i, o := range events {
		o.At, o.Observed = *clock, *clock
		if i == 6 {
			o.At = o.At.Add(-time.Millisecond)
		}
		if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
			t.Fatalf("admit %d: %v %v", i, ack, err)
		}
	}
	spans := 0
	for _, b := range pending(t, s) {
		if b.Signal == "traces" {
			spans++
		}
	}
	summary, err := s.Status()
	if err != nil || spans != 1 || summary.Counters["invalid_time"] != 1 {
		t.Fatalf("unexpected evidence spans=%d status=%+v err=%v", spans, summary, err)
	}
}

func TestExpiredStartAndClaimRecovery(t *testing.T) {
	s, clock := testStore(t)
	o := model.Observation{Adapter: "script", Run: "r", Attempt: "a", Actor: "maker", ID: "observation", Op: "attempt.start", At: *clock, Observed: *clock}
	ack, err := s.Admit(o)
	if err != nil {
		t.Fatal(err)
	}
	key, err := s.Reserve()
	if err != nil || key == "" {
		t.Fatalf("reserve: %v", err)
	}
	if err := s.transaction(false, func(d *state, now time.Time) (bool, error) {
		d.Queue[0].Attempts, d.Queue[0].Claim, d.Queue[0].Lease = 1, key, now.Add(5*time.Second)
		return true, nil
	}); err != nil {
		t.Fatal(err)
	}
	if token, err := s.Reserve(); err != nil || token != "" {
		t.Fatalf("worker lease was not respected: %v", err)
	}
	*clock = clock.Add(9 * time.Second)
	if token, err := s.Reserve(); err != nil || token == "" || token == key {
		t.Fatalf("worker lease did not recover: %v", err)
	}
	dup, err := s.Admit(o)
	if err != nil || dup.Status != "duplicate" || dup.Event != ack.Event {
		t.Fatalf("dedupe after lease crash: %+v %v", dup, err)
	}
	*clock = clock.Add(time.Duration(s.cfg.Limits.TTLSeconds) * time.Second)
	summary, err := s.Status()
	if err != nil || summary.Pending != 0 || summary.Counters["incomplete"] != 1 || summary.Counters["expired"] != 1 {
		t.Fatalf("expiration did not retire stale data: %+v %v", summary, err)
	}
}

func TestSharedReceiptFieldBridgesExactlyOneCheckWithoutGraphEdges(t *testing.T) {
	s, clock := testStore(t)
	for _, shape := range []string{"claim", "result"} {
		s.cfg.Shapes[shape].Fields["artifact_ref"] = config.Field{Type: "string", Optional: true, Share: "export"}
	}
	s.generation, _ = generationOf(s.cfg, s.Endpoint)
	root := t.TempDir()
	hook := func(event, id, turn, message string) {
		t.Helper()
		data, _ := json.Marshal(map[string]string{"hook_event_name": event, "session_id": "smoke", "cwd": root, "agent_id": id, "turn_id": turn, "agent_type": "maker", "last_assistant_message": message})
		o, ok := hosts.Decode("codex", root, data, s.cfg, *clock)
		if !ok {
			t.Fatalf("unhandled event %s", event)
		}
		if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
			t.Fatalf("observe: %+v %v", ack, err)
		}
	}
	fence := strings.Repeat(string(rune(96)), 3)
	receipt := func(value string) string {
		return fmt.Sprintf("%snodrail-receipt\n{\"decision\":\"ready\",\"issues\":0,\"artifact_ref\":%q}\n%s", fence, value, fence)
	}
	hook("SessionStart", "", "", "")
	hook("SubagentStart", "child1", "turn1", "")
	hook("SubagentStart", "child2", "turn2", "")
	hook("SubagentStop", "child2", "turn2", receipt("artifact2"))
	hook("SubagentStop", "child1", "turn1", receipt("artifact1"))
	for i, data := range []string{`{"outcome":"clear","artifact_ref":"artifact1"}`, `{"outcome":"clear"}`} {
		line := fmt.Sprintf(`{"id":"check-%d","at":"2026-01-01T00:00:00Z","run":"ci","op":"record","attempt":"external","source":"probe","data":%s}`, i, data)
		o, err := input.Script([]byte(line), s.cfg, *clock)
		if err != nil {
			t.Fatal(err)
		}
		if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
			t.Fatalf("record: %+v %v", ack, err)
		}
	}
	claims, checks, unmatched := map[string]int{}, map[string]int{}, 0
	for _, b := range pending(t, s) {
		if b.Signal != "logs" {
			continue
		}
		req := new(logs.ExportLogsServiceRequest)
		if err := proto.Unmarshal(b.Payload, req); err != nil {
			t.Fatal(err)
		}
		for _, l := range req.ResourceLogs[0].ScopeLogs[0].LogRecords {
			if l.EventName != "nodrail.record" {
				continue
			}
			ref, provenance := "", ""
			for _, f := range l.GetBody().GetKvlistValue().GetValues() {
				if f.Key == "artifact_ref" {
					ref = f.Value.GetStringValue()
				}
			}
			for _, a := range l.Attributes {
				if a.Key == "nodrail.provenance" {
					provenance = a.Value.GetStringValue()
				}
			}
			switch provenance {
			case "agent":
				claims[ref]++
			case "script":
				if len(l.TraceId) != 0 || len(l.SpanId) != 0 {
					t.Fatal("unrelated script acquired a native context")
				}
				if ref != "" {
					checks[ref]++
				} else {
					unmatched++
				}
			default:
				t.Fatalf("unexpected provenance %q", provenance)
			}
		}
	}
	if len(claims) != 2 || claims["artifact1"] != 1 || claims["artifact2"] != 1 || len(checks) != 1 || checks["artifact1"] != 1 || unmatched != 1 {
		t.Fatalf("unexpected associations: claims=%v checks=%v unlinked=%d", claims, checks, unmatched)
	}
}

func TestDanglingLinkRemainsUnresolved(t *testing.T) {
	s, clock := testStore(t)
	raw, err := os.ReadFile("../../testdata/dangling.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		o, err := input.Script([]byte(line), s.cfg, *clock)
		if err != nil {
			t.Fatal(err)
		}
		if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
			t.Fatalf("record: %+v %v", ack, err)
		}
	}
	logCount, spanCount, unresolved := 0, 0, 0
	for _, b := range pending(t, s) {
		switch b.Signal {
		case "logs":
			req := new(logs.ExportLogsServiceRequest)
			if err := proto.Unmarshal(b.Payload, req); err != nil {
				t.Fatal(err)
			}
			for _, l := range req.ResourceLogs[0].ScopeLogs[0].LogRecords {
				logCount++
				for _, a := range l.Attributes {
					if a.Key == "nodrail.link.0.state" && a.Value.GetStringValue() == "unresolved" {
						unresolved++
					}
				}
			}
		case "traces":
			req := new(traces.ExportTraceServiceRequest)
			if err := proto.Unmarshal(b.Payload, req); err != nil {
				t.Fatal(err)
			}
			for _, span := range req.ResourceSpans[0].ScopeSpans[0].Spans {
				spanCount++
				if len(span.Links) != 0 {
					t.Fatal("dangling link became span context")
				}
			}
		}
	}
	if logCount != 3 || spanCount != 1 || unresolved != 1 {
		t.Fatalf("unexpected result: logs=%d spans=%d unresolved=%d", logCount, spanCount, unresolved)
	}
}

func TestProjectionChangeBetweenRequestsRetiresUndeliveredData(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nodrail.yaml")
	yaml, err := os.ReadFile("../../testdata/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, yaml, 0600); err != nil {
		t.Fatal(err)
	}
	nextYAML := strings.Replace(string(yaml), "names: true", "names: false", 1)
	var requests atomic.Int32
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		if err := os.WriteFile(path, []byte(nextYAML), 0600); err != nil {
			t.Error(err)
		}
		w.WriteHeader(200)
	}))
	defer receiver.Close()
	t.Setenv("NODRAIL_OTLP_ENDPOINT", receiver.URL)
	base := filepath.Join(t.TempDir(), "state")
	endpoint, _ := url.Parse(receiver.URL)
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	s, err := Open(cfg, path, base, "test", endpoint)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"one", "two"} {
		now := time.Now()
		if _, err := s.Admit(model.Observation{Adapter: "script", Run: id, Attempt: id, Actor: "maker", ID: id, At: now, Observed: now, Op: "attempt.start"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Flush(context.Background(), ""); !errors.Is(err, ErrGeneration) {
		t.Fatalf("expected generation change, got %v", err)
	}
	if requests.Load() != 1 {
		t.Fatalf("sent %d requests across projection change", requests.Load())
	}
	cfg, err = config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	s, err = Open(cfg, path, base, "test", endpoint)
	if err != nil {
		t.Fatal(err)
	}
	summary, err := s.Status()
	if err != nil || summary.Pending != 0 || summary.Counters["stale"] != 1 {
		t.Fatalf("stale generation survived: %+v %v", summary, err)
	}
}

func TestUnconfiguredReceiptsAndReusedChildWithoutTurn(t *testing.T) {
	s, clock := testStore(t)
	s.cfg.Hosts["claude-code"] = config.Host{}
	s.generation, _ = generationOf(s.cfg, s.Endpoint)
	root := t.TempDir()
	for _, event := range []string{"SessionStart", "SubagentStart", "SubagentStop", "SubagentStart", "SubagentStop"} {
		data, _ := json.Marshal(map[string]string{"hook_event_name": event, "session_id": "fixture", "cwd": root,
			"agent_id": "reused", "agent_type": "maker", "last_assistant_message": "private prose"})
		o, ok := hosts.Decode("claude-code", root, data, s.cfg, *clock)
		if !ok || o.Extra != nil || o.ReceiptState != "" {
			t.Fatalf("unexpected receipt handling on %s", event)
		}
		if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
			t.Fatalf("event not admitted: %+v %v", ack, err)
		}
		*clock = clock.Add(20 * time.Millisecond)
	}
	spans, ambiguous := 0, 0
	for _, b := range pending(t, s) {
		if b.Signal == "traces" {
			spans++
		}
		if b.Signal != "logs" {
			continue
		}
		req := new(logs.ExportLogsServiceRequest)
		if err := proto.Unmarshal(b.Payload, req); err != nil {
			t.Fatal(err)
		}
		for _, l := range req.ResourceLogs[0].ScopeLogs[0].LogRecords {
			for _, a := range l.Attributes {
				if a.Key == "nodrail.incomplete" && a.Value.GetStringValue() == "ambiguous_end" {
					ambiguous++
				}
			}
		}
	}
	if spans != 1 || ambiguous != 1 {
		t.Fatalf("expected only the first matched stop, got %d spans and %d ambiguous ends", spans, ambiguous)
	}
}

func TestNamesDisabledOmitsScriptActorFromDurableState(t *testing.T) {
	s, clock := testStore(t)
	s.cfg.Projection.Names = false
	s.generation, _ = generationOf(s.cfg, s.Endpoint)
	o := model.Observation{Adapter: "script", Run: "CANARY_RUN", Attempt: "CANARY_ATTEMPT", Actor: "CANARY_ACTOR", ID: "CANARY_EVENT",
		At: *clock, Observed: *clock, Op: "attempt.start"}
	if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
		t.Fatalf("admission: %+v %v", ack, err)
	}
	snapshot, err := os.ReadFile(filepath.Join(s.dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(snapshot, []byte("CANARY")) {
		t.Fatal("private script identity appeared on disk")
	}
	for _, queued := range pending(t, s) {
		if bytes.Contains(queued.Payload, []byte("CANARY")) {
			t.Fatal("private script identity appeared in projected payload")
		}
	}
}

func TestMetricWindowsRemainOrderedAcrossRestartAndClockRollback(t *testing.T) {
	s, clock := testStore(t)
	for i := range 3 {
		// Reopen on the second sample while keeping the same fake observed clock.
		if i == 1 {
			reopened, err := Open(s.cfg, s.path, filepath.Dir(s.dir), s.version, s.Endpoint)
			if err != nil {
				t.Fatal(err)
			}
			reopened.now, reopened.random = s.now, s.random
			s = reopened
		}
		if i == 2 {
			*clock = clock.Add(-time.Millisecond)
		}
		o := model.Observation{Adapter: "script", Run: "r", Attempt: "a", ID: fmt.Sprint(i), Op: "record",
			Source: "report", Class: "receipt", At: *clock, Observed: *clock,
			Data: map[string]any{"decision": "ready", "issues": int64(i)}}
		if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
			t.Fatalf("metric admission: %+v %v", ack, err)
		}
	}
	var last uint64
	total := 0
	for _, queued := range pending(t, s) {
		if queued.Signal != "metrics" {
			continue
		}
		req := new(metrics.ExportMetricsServiceRequest)
		if err := proto.Unmarshal(queued.Payload, req); err != nil {
			t.Fatal(err)
		}
		for _, m := range req.ResourceMetrics[0].ScopeMetrics[0].Metrics {
			if m.Name != "sample.claims" {
				continue
			}
			p := m.GetSum().DataPoints[0]
			if p.TimeUnixNano <= p.StartTimeUnixNano || last != 0 && p.StartTimeUnixNano != last {
				t.Fatal("metric windows overlapped or moved backwards")
			}
			if len(p.Attributes) != 1 || p.Attributes[0].Key != "decision" || p.Attributes[0].Value.GetStringValue() != "ready" {
				t.Fatal("presence of a label outside the declared enum")
			}
			last = p.TimeUnixNano
			total++
		}
	}
	if total != 3 {
		t.Fatalf("found %d points, expected 3", total)
	}
}

func TestSenderCommitsAfterContention(t *testing.T) {
	s, clock := testStore(t)
	var requests atomic.Int32
	unlocked := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if requests.Add(1) != 1 {
			t.Error("receiver got a duplicate")
			return
		}
		lock, err := os.OpenFile(filepath.Join(s.dir, "lock"), os.O_RDWR, 0600)
		if err != nil {
			t.Error(err)
			close(unlocked)
			return
		}
		if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX); err != nil {
			t.Error(err)
		}
		// The receiver accepted the POST while another writer held the
		// state lock beyond the normal hook wait budget.
		time.AfterFunc(400*time.Millisecond, func() {
			lock.Close()
			close(unlocked)
		})
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	t.Setenv("NODRAIL_OTLP_ENDPOINT", server.URL)
	s.Endpoint, _ = url.Parse(server.URL)
	s.generation, _ = generationOf(s.cfg, s.Endpoint)
	if _, err := s.Admit(model.Observation{Adapter: "script", Run: "r", Attempt: "a", ID: "id", At: *clock, Observed: *clock, Op: "attempt.start"}); err != nil {
		t.Fatal(err)
	}
	summary, err := s.Flush(context.Background(), "")
	if requests.Load() != 0 {
		<-unlocked
	}
	if err != nil || summary.Pending != 0 || requests.Load() != 1 || summary.Counters["delivered"] != 1 {
		t.Fatalf("failed to commit accepted request: %+v %v", summary, err)
	}
}

func TestBatchRetryDoesNotOvertakeOrSpendLaterAttempts(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if requests.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer server.Close()
	t.Setenv("NODRAIL_OTLP_ENDPOINT", server.URL)
	s, now := testStore(t)
	s.Endpoint, _ = url.Parse(server.URL)
	s.generation, _ = generationOf(s.cfg, s.Endpoint)
	for _, run := range []string{"a", "b", "c"} {
		if _, err := s.Admit(model.Observation{Adapter: "script", Run: run, Attempt: run, ID: run, At: *now, Observed: *now, Op: "attempt.start"}); err != nil {
			t.Fatal(err)
		}
	}
	short, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := s.Flush(short, ""); !errors.Is(err, ErrIncomplete) || requests.Load() != 0 {
		t.Fatalf("sender with insufficient time started a POST: %v, requests=%d", err, requests.Load())
	}
	if _, err := s.Flush(context.Background(), ""); !errors.Is(err, ErrIncomplete) {
		t.Fatalf("expected deferred batch, got %v", err)
	}
	q := pending(t, s)
	if len(q) != 3 || requests.Load() != 1 || q[0].Attempts != 1 {
		t.Fatalf("queue=%d requests=%d", len(q), requests.Load())
	}
	for _, item := range q[1:] {
		if item.Attempts != 0 || item.Claim != "" || !item.Lease.IsZero() {
			t.Fatal("unsent item consumed a retry or retained a claim")
		}
	}
	*now = now.Add(2 * time.Minute)
	if _, err := s.Flush(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 4 || len(pending(t, s)) != 0 {
		t.Fatal("retry did not drain the ordered batch")
	}
}

func TestStageQueuePressure(t *testing.T) {
	t.Run("atomic_end", func(t *testing.T) {
		s, clock := testStore(t)
		s.cfg.Limits.QueueItems = 3
		o := model.Observation{Adapter: "script", Run: "r", Attempt: "one", Stage: "build", RequireStage: true, ID: "start", Op: "attempt.start", At: *clock, Observed: *clock}
		if a, err := s.Admit(o); err != nil || a.Status != "accepted" {
			t.Fatalf("start: %+v %v", a, err)
		}
		// Two remaining slots cannot hold the log, span and histogram.
		o.ID, o.Op = "end", "attempt.end"
		if _, err := s.Admit(o); !errors.Is(err, ErrFull) {
			t.Fatalf("partial end accepted: %v", err)
		}
		summary, err := s.Status()
		if err != nil || summary.Active != 1 || summary.Pending != 1 || summary.Counters["stages_completed"] != 0 || summary.Counters["dropped"] != 1 {
			t.Fatalf("end partially committed: %+v %v", summary, err)
		}
		// Simulate delivery of the start, then retry with the same ID.
		if err := s.transaction(false, func(d *state, _ time.Time) (bool, error) {
			d.Queue = nil
			return true, nil
		}); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"accepted", "duplicate"} {
			if a, err := s.Admit(o); err != nil || a.Status != want {
				t.Fatalf("retry: %+v %v", a, err)
			}
		}
		summary, err = s.Status()
		if err != nil || summary.Active != 0 || summary.Pending != 3 || summary.Counters["stages_completed"] != 1 {
			t.Fatalf("end retry: %+v %v", summary, err)
		}
	})
	t.Run("expiry_before_health", func(t *testing.T) {
		s, clock := testStore(t)
		s.cfg.Limits.QueueItems = 1
		o := model.Observation{Adapter: "script", Run: "r", Attempt: "one", Stage: "build", Op: "attempt.start", At: *clock, Observed: *clock}
		if _, err := s.Admit(o); err != nil {
			t.Fatal(err)
		}
		*clock = clock.Add(25 * time.Hour)
		if _, err := s.ExportHealth(); !errors.Is(err, ErrFull) {
			t.Fatalf("health should yield to expiry: %v", err)
		}
		// Look back before expiry so the read cannot repeat the cleanup.
		*clock = clock.Add(-24 * time.Hour)
		q := pending(t, s)
		if len(q) != 1 || !bytes.Contains(q[0].Payload, []byte("nodrail.stage.incomplete")) {
			t.Fatal("health export discarded the stage diagnostic")
		}
	})
}

func TestIncompleteStageExpiryAndEviction(t *testing.T) {
	for _, reason := range []string{"expired", "evicted"} {
		t.Run(reason, func(t *testing.T) {
			s, clock := testStore(t)
			s.cfg.Limits.ActiveItems = 1
			o := model.Observation{Adapter: "script", Run: "r", Attempt: "a", Stage: "review", Actor: "secret_actor", Op: "attempt.start", At: *clock, Observed: *clock}
			ack, err := s.Admit(o)
			if err != nil {
				t.Fatal(err)
			}
			if reason == "expired" {
				*clock = clock.Add(25 * time.Hour)
			} else {
				*clock = clock.Add(time.Second)
				o.Run = "other"
				if _, err := s.Admit(o); err != nil {
					t.Fatal(err)
				}
			}
			for range 2 {
				summary, err := s.Status()
				if err != nil || summary.Counters["stages_incomplete"] != 1 || summary.Counters["stages_completed"] != 0 {
					t.Fatalf("stage accounting: %+v %v", summary, err)
				}
			}
			found := 0
			for _, b := range pending(t, s) {
				if b.Signal != "logs" {
					t.Fatal("inferred completion or duration")
				}
				var req logs.ExportLogsServiceRequest
				if err := proto.Unmarshal(b.Payload, &req); err != nil {
					t.Fatal(err)
				}
				l := req.ResourceLogs[0].ScopeLogs[0].LogRecords[0]
				if l.EventName != "nodrail.stage.incomplete" {
					continue
				}
				found++
				attrs := map[string]string{}
				for _, a := range l.Attributes {
					attrs[a.Key] = a.Value.GetStringValue()
				}
				if attrs["nodrail.stage.ref"] != ack.Attempt || attrs["nodrail.stage"] != "review" || attrs["nodrail.incomplete"] != reason || bytes.Contains(b.Payload, []byte("secret_actor")) || fmt.Sprintf("00-%x-%x-01", l.TraceId, l.SpanId) != ack.Traceparent {
					t.Fatal("missing identity, incorrect reason or privacy leak")
				}
			}
			if found != 1 {
				t.Fatalf("got %d incomplete records", found)
			}
		})
	}
}
