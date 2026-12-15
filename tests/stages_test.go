package tests

import (
	"bytes"
	"fmt"
	"maps"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	trace "go.opentelemetry.io/proto/otlp/trace/v1"
)

// Exercise the same producer contract with and without delegation. Use the
// exported identities, because raw attempt names are private to the producer.
func TestStageRecipe(t *testing.T) {
	bin := buildScriptCLI(t)
	dir := filepath.Join("..", "examples", "stages")
	config, err := filepath.Abs(filepath.Join(dir, "nodrail.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"single", "multi"} {
		t.Run(mode, func(t *testing.T) {
			input, err := os.ReadFile(filepath.Join(dir, mode+".jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			r := new(scriptReceiver)
			srv := httptest.NewServer(r)
			defer srv.Close()
			env := scriptTestEnv(t, srv.URL, filepath.Join(t.TempDir(), "state"), "")
			acks := runRecord(t, bin, config, env, string(input))
			if len(acks) != 24 {
				t.Fatalf("expected 24 events, got %d", len(acks))
			}
			for i, a := range acks {
				if a["status"] != "accepted" {
					t.Fatalf("line %d: %v", i+1, a)
				}
			}
			waitForDrain(t, bin, config, env)
			logs, spans, _ := r.counts()
			totals := r.metricSummary()
			if logs != 24 || spans != 6 || !maps.Equal(totals["workflow.entries"].Labels, map[string]float64{"implement": 2, "verify": 2, "review": 1}) || !maps.Equal(totals["workflow.results"].Labels, map[string]float64{"fail": 1, "pass": 1}) {
				t.Fatalf("logs=%d spans=%d metrics=%v", logs, spans, totals)
			}

			r.mu.Lock()
			defer r.mu.Unlock()
			byRef := map[string]*trace.Span{}
			for _, req := range r.traces {
				for _, res := range req.ResourceSpans {
					for _, scope := range res.ScopeSpans {
						for _, s := range scope.Spans {
							byRef[protoAttr(s.Attributes, "nodrail.attempt").GetStringValue()] = s
						}
					}
				}
			}
			// Start lines for the root and its five stage attempts in both fixtures.
			var attempts []*trace.Span
			for _, line := range []int{1, 2, 6, 11, 15, 20} {
				s := byRef[acks[line-1]["attempt"].(string)]
				if s == nil {
					t.Fatalf("missing span for line %d", line)
				}
				attempts = append(attempts, s)
			}
			if len(byRef) != len(attempts) {
				t.Fatal("attempts collapsed")
			}
			records := map[string]map[string]string{}
			fields := map[string]string{"event": "phase", "receipt": "verdict", "evidence": "result"}
			for _, req := range r.logs {
				for _, res := range req.ResourceLogs {
					for _, scope := range res.ScopeLogs {
						for _, l := range scope.LogRecords {
							class := protoAttr(l.Attributes, "nodrail.class").GetStringValue()
							if class == "" {
								continue
							}
							ref := protoAttr(l.Attributes, "nodrail.attempt").GetStringValue()
							s := byRef[ref]
							if s == nil || !bytes.Equal(s.SpanId, l.SpanId) || !bytes.Equal(s.TraceId, l.TraceId) || protoAttr(l.Attributes, "nodrail.provenance").GetStringValue() != "script" {
								t.Fatal("record lost attempt or producer")
							}
							if protoAttr(l.Attributes, "nodrail.stage.ref").GetStringValue() != ref ||
								protoAttr(l.Attributes, "nodrail.stage").GetStringValue() != protoAttr(s.Attributes, "nodrail.stage").GetStringValue() {
								t.Fatal("stage lost on record")
							}
							if records[ref] == nil {
								records[ref] = map[string]string{}
							}
							records[ref][class] = protoAttr(l.Body.GetKvlistValue().GetValues(), fields[class]).GetStringValue()
						}
					}
				}
			}
			root := attempts[0]
			for i, want := range []struct {
				phase, actor, claim, result string
				links                       map[string]int
			}{
				{"implement", "maker", "ready", "", nil},
				{"verify", "tester", "redo", "fail", map[string]int{"checks": 1}},
				{"implement", "maker", "ready", "", map[string]int{"repeats": 1}},
				{"verify", "tester", "ready", "pass", map[string]int{"checks": 3, "repeats": 2}},
				{"review", "reviewer", "ready", "", map[string]int{"checks": 3}},
			} {
				s := attempts[i+1]
				actor := protoAttr(s.Attributes, "nodrail.actor").GetStringValue()
				if mode == "single" {
					want.actor = "engineer"
				}
				got := records[protoAttr(s.Attributes, "nodrail.attempt").GetStringValue()]
				if !bytes.Equal(s.ParentSpanId, root.SpanId) || !bytes.Equal(s.TraceId, root.TraceId) || actor != want.actor || protoAttr(s.Attributes, "nodrail.stage").GetStringValue() != want.phase ||
					protoAttr(s.Attributes, "nodrail.stage.ref").GetStringValue() != protoAttr(s.Attributes, "nodrail.attempt").GetStringValue() || got["event"] != want.phase || got["receipt"] != want.claim || got["evidence"] != want.result {
					t.Fatalf("stage %d: actor=%s records=%v", i+1, actor, got)
				}
				linked := map[string]int{}
				for _, link := range s.Links {
					for j, target := range attempts {
						if bytes.Equal(link.SpanId, target.SpanId) && bytes.Equal(link.TraceId, target.TraceId) {
							linked[protoAttr(link.Attributes, "nodrail.relation").GetStringValue()] = j
						}
					}
				}
				if len(s.Links) != len(want.links) || !maps.Equal(linked, want.links) {
					t.Fatalf("stage %d links=%v", i+1, linked)
				}
				evidence := ""
				if want.result != "" {
					evidence = fmt.Sprintf("  suite=%s", want.result)
				}
				t.Logf("%d  %-10s  actor=%-9s  receipt=%s%s", i+1, got["event"], actor, got["receipt"], evidence)
			}
		})
	}
}

// Separate processes model a skill handing work to a script and a test
// runner reporting later. A shared actor or clock is never an ownership key.
func TestStageProducerBoundaries(t *testing.T) {
	bin := buildScriptCLI(t)
	cfg, err := filepath.Abs("../examples/stages/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	r := new(scriptReceiver)
	srv := httptest.NewServer(r)
	defer srv.Close()
	env := scriptTestEnv(t, srv.URL, filepath.Join(t.TempDir(), "state"), "")
	start := func(id, extra string) string {
		return fmt.Sprintf(`{"id":"s%s","run":"work","op":"start","at":"2026-01-01T00:00:00Z","attempt":"%s","actor":"shared"%s}`+"\n", id, id, extra)
	}
	end := func(id string) string {
		return fmt.Sprintf(`{"id":"e%s","run":"work","op":"end","at":"2026-01-01T00:01:00Z","attempt":"%s"}`+"\n", id, id)
	}
	root := start("a", `,"stage":"handoff"`)
	a := runRecord(t, bin, cfg, env, root+start("b", `,"parent":"a"`)+start("c", `,"parent":"a","stage":"verify"`))
	if len(a) != 3 {
		t.Fatal(a)
	}
	for _, ack := range a {
		if ack["status"] != "accepted" {
			t.Fatal(a)
		}
	}
	invalid := root + start("a", `,"stage":"review"`) + start("d", `,"stage":"undeclared"`) + start("e", `,"stage":3`) +
		`{"id":"reject","run":"work","at":"2026-01-01T00:00:01Z","op":"record","attempt":"a","stage":"verify","source":"suite","data":{"result":"pass"}}
{"id":"bad-end","run":"work","at":"2026-01-01T00:00:01Z","op":"end","attempt":"a","stage":"verify"}
`
	bad := runRecord(t, bin, cfg, env, invalid)
	if len(bad) != 6 || bad[0]["status"] != "duplicate" {
		t.Fatalf("retries: %v", bad)
	}
	for i, code := range []string{"duplicate_id_conflict", "unknown_stage", "invalid_stage", "stage_not_allowed", "stage_not_allowed"} {
		if bad[i+1]["code"] != code {
			t.Fatalf("expected %s: %v", code, bad[i+1])
		}
	}
	// The parent ends first. The original children keep their start-time
	// context. A newly started child cannot inherit a closed stage.
	final := end("a") + start("late", `,"parent":"a"`) + end("late") + end("c") + end("b")
	acks := runRecord(t, bin, cfg, env, final)
	if len(acks) != 5 {
		t.Fatal(acks)
	}
	for _, ack := range acks {
		if ack["status"] != "accepted" {
			t.Fatal(acks)
		}
	}
	waitForDrain(t, bin, cfg, env)
	if logs, spans, _ := r.counts(); logs != 8 || spans != 4 {
		t.Fatalf("logs=%d spans=%d", logs, spans)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	rootRef := a[0]["attempt"].(string)
	want := map[string]string{rootRef: rootRef, a[1]["attempt"].(string): rootRef, a[2]["attempt"].(string): a[2]["attempt"].(string), acks[1]["attempt"].(string): ""}
	for _, req := range r.traces {
		for _, res := range req.ResourceSpans {
			for _, scope := range res.ScopeSpans {
				for _, s := range scope.Spans {
					id := protoAttr(s.Attributes, "nodrail.attempt").GetStringValue()
					if got := protoAttr(s.Attributes, "nodrail.stage.ref").GetStringValue(); got != want[id] {
						t.Fatalf("stage ref %s want %v", got, want[id])
					}
					delete(want, id)
				}
			}
		}
	}
	if len(want) != 0 {
		t.Fatal("missing traces")
	}
}
