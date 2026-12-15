package tests

import (
	"bytes"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	trace "go.opentelemetry.io/proto/otlp/trace/v1"
)

func TestDispatcherRecipe(t *testing.T) {
	bin := buildScriptCLI(t)
	dir := filepath.Join("..", "examples", "dispatcher")
	cfg, err := filepath.Abs(filepath.Join(dir, "nodrail.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	input, err := os.ReadFile(filepath.Join(dir, "dispatch.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	r := new(scriptReceiver)
	srv := httptest.NewServer(r)
	defer srv.Close()
	env := scriptTestEnv(t, srv.URL, filepath.Join(t.TempDir(), "state"), "")
	var parent string
	var original []map[string]any
	for _, status := range []string{"accepted", "duplicate"} {
		acks := runRecord(t, bin, cfg, env, string(input))
		if len(acks) != 9 {
			t.Fatalf("got %d acks", len(acks))
		}
		for _, ack := range acks {
			if ack["status"] != status || ack["hint"] != nil {
				t.Fatalf("unexpected ack: %v", ack)
			}
		}
		ctx, _ := acks[0]["traceparent"].(string)
		if ctx == "" || parent != "" && ctx != parent {
			t.Fatal("unstable start traceparent")
		}
		parent = ctx
		original = acks
	}
	lines := fmt.Sprintf(`{"op":"start","id":"bad","at":"2026-01-01T00:00:09+00:00","run":"r1","attempt":"x","actor":"PRIVATE_CANARY"}
{"op":"start","id":"bad2","at":"2026-01-01T00:00:09Z","run":"r1","attempt":"x","actor":"PRIVATE_CANARY"}
{"op":"start","id":"s","at":"2026-01-01T00:00:09Z","run":"r1","attempt":"x","actor":"PRIVATE_CANARY"}
{"op":"start","id":"s","at":"2026-01-01T00:00:09Z","run":"r2","attempt":"driver","actor":"runner","stage":"dispatch","traceparent":%q}
{"op":"end","id":"e","at":"2026-01-01T00:00:10Z","run":"r2","attempt":"driver"}
`, parent)
	acks := runRecord(t, bin, cfg, env, lines)
	if len(acks) != 5 {
		t.Fatal(acks)
	}
	for i, c := range []struct{ code, part string }{{"invalid_timestamp", "ending in Z"}, {"ambiguous_root", "fresh run ID"}, {"duplicate_id_conflict", "original line"}} {
		a := acks[i]
		h, _ := a["hint"].(string)
		if a["line"] != float64(i+1) || a["status"] != "rejected" || a["code"] != c.code || !strings.Contains(h, c.part) || strings.Contains(fmt.Sprint(a), "PRIVATE_CANARY") {
			t.Fatalf("unsafe or unclear rejection: %v", a)
		}
	}
	if acks[3]["status"] != "accepted" || acks[4]["status"] != "accepted" {
		t.Fatal(acks)
	}
	waitForDrain(t, bin, cfg, env)
	totals := r.metricSummary()
	if logs, spans, _ := r.counts(); logs != 11 || spans != 4 || totals["dispatcher.attempts"].Sum != 4 || totals["dispatcher.denials"].Sum != 1 || totals["dispatcher.denials"].Labels["missing_check"] != 1 || totals["dispatcher.reviews"].Sum != 2 {
		t.Fatalf("logs=%d spans=%d totals=%v", logs, spans, totals)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	spans := map[string]*trace.Span{}
	for _, q := range r.traces {
		for _, res := range q.ResourceSpans {
			for _, scope := range res.ScopeSpans {
				for _, s := range scope.Spans {
					spans[protoAttr(s.Attributes, "nodrail.attempt").GetStringValue()] = s
					if protoAttr(s.Attributes, "nodrail.key.work").GetStringValue() != "demo-42" {
						t.Fatal("lost work key")
					}
				}
			}
		}
	}
	lookup := func(ack map[string]any) *trace.Span {
		t.Helper()
		s := spans[ack["attempt"].(string)]
		if s == nil {
			t.Fatalf("no span for %v", ack)
		}
		return s
	}
	root, next := lookup(original[0]), lookup(acks[3])
	if !bytes.Equal(root.TraceId, next.TraceId) || !bytes.Equal(root.SpanId, next.ParentSpanId) || original[0]["run"] == acks[3]["run"] {
		t.Fatal("resume lost trace or reused run")
	}
	first, retry := lookup(original[2]), lookup(original[5])
	if !bytes.Equal(first.ParentSpanId, root.SpanId) || !bytes.Equal(retry.ParentSpanId, root.SpanId) || len(retry.Links) != 1 || !bytes.Equal(first.SpanId, retry.Links[0].SpanId) {
		t.Fatal("missing local parent or retry link")
	}
	for _, q := range r.logs {
		for _, res := range q.ResourceLogs {
			for _, scope := range res.ScopeLogs {
				for _, l := range scope.LogRecords {
					if protoAttr(l.Attributes, "nodrail.source").GetStringValue() == "refused" && !bytes.Equal(l.SpanId, root.SpanId) {
						t.Fatal("denial must belong to dispatcher")
					}
				}
			}
		}
	}
}
