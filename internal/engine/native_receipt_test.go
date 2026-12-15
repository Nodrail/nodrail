package engine

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"time"

	logs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	metrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	traces "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/protobuf/proto"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/hosts"
)

func TestOrderedBackgroundPromptChange(t *testing.T) {
	s, clock := testStore(t)
	h := s.cfg.Hosts["claude-code"]
	h.Continuations = "ordered"
	s.cfg.Hosts["claude-code"] = h
	s.cfg.Projection.Names = false
	s.generation, _ = generationOf(s.cfg, s.Endpoint)
	root := t.TempDir()
	send := func(event, id, role, prompt, message string) {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{
			"cwd": root, "hook_event_name": event, "session_id": "PRIVATE_SESSION",
			"agent_id": id, "agent_type": role, "prompt_id": prompt, "last_assistant_message": message,
		})
		o, ok := hosts.Decode("claude-code", root, payload, s.cfg, *clock)
		if !ok {
			t.Fatal("decode")
		}
		if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
			t.Fatalf("%v %v", ack, err)
		}
		*clock = clock.Add(time.Second)
	}
	send("SessionStart", "", "", "", "")
	for _, id := range []string{"a", "b"} {
		send("SubagentStart", id, "maker", "PRIVATE_PARENT", "")
	}
	send("SubagentStop", "a", "", "PRIVATE_NEXT", "untyped")
	send("SubagentStop", "a", "other", "PRIVATE_NEXT", "wrong")
	send("SubagentStop", "b", "maker", "PRIVATE_NEXT", "first")
	send("SubagentStop", "a", "maker", "PRIVATE_NEXT", "second")
	send("SubagentStart", "a", "maker", "PRIVATE_NEXT", "")
	send("SubagentStop", "a", "maker", "PRIVATE_NEXT", "second") // delayed replay
	send("SubagentStop", "a", "maker", "PRIVATE_PARENT", "wrong prompt on reuse")
	send("SubagentStop", "a", "maker", "PRIVATE_NEXT", "new result")
	status, err := s.Status()
	if err != nil || status.Counters["native_attempts_completed"] != 3 ||
		status.Counters["native_continuations_completed"] != 1 || status.Counters["native_unmatched_stops"] != 4 {
		t.Fatalf("unexpected pairing: %v %v", status.Counters, err)
	}
}

func TestOrderedClaudeOccurrences(t *testing.T) {
	s, clock := testStore(t)
	h := s.cfg.Hosts["claude-code"]
	h.Continuations = "ordered"
	s.cfg.Hosts["claude-code"] = h
	s.cfg.Projection.Names = false
	s.cfg.Stages = map[string]config.Stage{"verify": {Start: &config.StageStart{Agent: "maker"}}}
	s.generation, _ = generationOf(s.cfg, s.Endpoint)
	root := t.TempDir()
	hook := func(event, id, role, prompt, msg string) {
		t.Helper()
		payload := map[string]string{"cwd": root, "hook_event_name": event, "session_id": "PRIVATE_SESSION",
			"agent_id": id, "agent_type": role, "prompt_id": prompt, "last_assistant_message": msg}
		raw, _ := json.Marshal(payload)
		o, ok := hosts.Decode("claude-code", root, raw, s.cfg, *clock)
		if !ok {
			t.Fatalf("invalid %s", event)
		}
		if ack, err := s.Admit(o); err != nil || ack.Status != "accepted" {
			t.Fatalf("%v %v", ack, err)
		}
		*clock = clock.Add(time.Second)
	}
	const agent = "PRIVATE_CHILD"
	const prompt = "PRIVATE_PROMPT"
	fence := strings.Repeat(string(rune(96)), 3)
	receipt := "\n" + fence + "nodrail-receipt\n" + `{"decision":"ready","issues":2}` + "\n" + fence
	start := func() { hook("SubagentStart", agent, "maker", prompt, "") }
	end := func(text string) { hook("SubagentStop", agent, "maker", prompt, text+receipt) }
	hook("SessionStart", "", "", "", "")
	start()
	end("PRIVATE_FIRST")
	end("PRIVATE_FIRST") // already closed
	start()
	hook("SessionStart", "", "", "", "") // host compaction
	end("PRIVATE_FIRST")                 // delayed replay
	hook("SubagentStop", agent, "maker", "wrong", "other"+receipt)
	hook("SubagentStop", agent, "other", prompt, "bad")
	end("PRIVATE_SECOND")
	start()
	end("PRIVATE_FIRST") // two occurrences late
	end("PRIVATE_THIRD")
	hook("SubagentStop", "untyped", "", "", "")
	hook("SubagentStop", "unknown", "maker", "", "unmatched"+receipt)
	start()
	start()
	end("PRIVATE_OVERLAP")
	var refs []string
	var stable string
	diagnostics := map[string]int{}
	claims, spans := 0, 0
	for _, b := range pending(t, s) {
		if bytes.Contains(b.Payload, []byte("PRIVATE_")) {
			t.Fatal("private data exported")
		}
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
			a := map[string]string{}
			for _, kv := range l.Attributes {
				a[kv.Key] = kv.Value.GetStringValue()
			}
			if a["nodrail.actor"] != "" {
				t.Fatal("actor projected despite hidden names")
			}
			if reason := a["nodrail.incomplete"]; reason != "" {
				diagnostics[reason]++
				if len(l.SpanId) != 0 || l.EventName == "nodrail.record" {
					t.Fatal("diagnostic scored")
				}
				continue
			}
			if l.EventName != "nodrail.attempt.end" && l.EventName != "nodrail.record" {
				continue
			}
			if stable == "" {
				stable = a["nodrail.agent.ref"]
			}
			ref := a["nodrail.attempt"]
			if stable == "" || stable != a["nodrail.agent.ref"] || ref == "" || ref != a["nodrail.stage.ref"] {
				t.Fatal("bad identity")
			}
			if l.EventName == "nodrail.record" {
				claims++
				if len(refs) == 0 || refs[len(refs)-1] != ref {
					t.Fatal("receipt crossed occurrences")
				}
			} else {
				if len(refs) > 0 && (a["nodrail.agent.previous"] != refs[len(refs)-1] || a["nodrail.correlation"] != "ordered" || refs[len(refs)-1] == ref) {
					t.Fatal("bad continuation")
				}
				refs = append(refs, ref)
			}
		}
	}
	status, err := s.Status()
	if err != nil || len(refs) != 3 || claims != 3 || spans != 3 || diagnostics["possible_replay"] != 2 || diagnostics["untyped_stop"] != 1 || diagnostics["mismatched_attempt_end"] != 2 || diagnostics["ambiguous_end"] != 1 ||
		status.Counters["native_untyped_stops"] != 1 || status.Counters["native_unmatched_stops"] != 7 || status.Counters["native_continuations_completed"] != 2 || status.Counters["stages_completed"] != 3 {
		t.Fatalf("refs=%d claims=%d spans=%d diagnostics=%v status=%v err=%v", len(refs), claims, spans, diagnostics, status.Counters, err)
	}
}

func TestClaudeContinuationAndDelivery(t *testing.T) {
	fence := strings.Repeat(string(rune(96)), 3)
	ready := fence + "nodrail-receipt\n" + `{"decision":"ready","issues":2,"note":"PRIVATE_NOTE"}` + "\n" + fence
	redo := strings.Replace(ready, "ready", "redo", 1)
	for _, tc := range []struct {
		name       string
		receipts   int
		diagnostic string
	}{
		{"post", 1, ""}, {"direct", 1, ""}, {"both", 1, ""}, {"late", 1, ""}, {"late-repeat", 1, "duplicate"},
		{"conflict", 0, "conflict"}, {"conflicting-posts", 0, "conflict"}, {"denied", 0, ""}, {"failed", 0, ""},
		{"no-pre", 0, "unmatched"}, {"other-actor", 0, "unmatched"}, {"wrong-session", 0, "unmatched"},
		{"unknown", 0, ""}, {"missing", 0, "absent"}, {"hidden", 1, ""}, {"malformed", 0, "invalid"},
		{"duplicate-start", 0, "ambiguous_end"}, {"duplicate-stop", 1, "missing_start"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, clock := testStore(t)
			s.cfg.Projection.Names = tc.name != "hidden"
			s.cfg.Stages = map[string]config.Stage{"verify": {Start: &config.StageStart{Agent: "maker"}}}
			s.cfg.Hosts["claude-code"].Receipts["other"] = "report"
			s.generation, _ = generationOf(s.cfg, s.Endpoint)
			root := t.TempDir()
			actor := "maker"
			if tc.name == "unknown" {
				actor = "PRIVATE_UNKNOWN"
			}
			sid, tool := "PRIVATE_SESSION", "PRIVATE_TOOL"
			hook := func(event, id, role, msg string) Ack {
				t.Helper()
				payload := map[string]any{"cwd": root, "hook_event_name": event, "session_id": sid, "agent_id": id, "agent_type": role}
				if strings.Contains(event, "ToolUse") {
					payload["tool_use_id"] = tool
					payload["tool_name"] = "SubagentHandback"
					payload["tool_input"] = map[string]string{"message": msg}
				} else if event == "SubagentStop" {
					payload["last_assistant_message"] = msg
				}
				raw, _ := json.Marshal(payload)
				o, ok := hosts.Decode("claude-code", root, raw, s.cfg, *clock)
				if !ok {
					t.Fatalf("decode %s", event)
				}
				a, err := s.Admit(o)
				if err != nil || (a.Status != "accepted" && a.Status != "duplicate") {
					t.Fatalf("%s %v %v", event, a, err)
				}
				return a
			}
			const id = "PRIVATE_CHILD"
			original := hook("SessionStart", "", "", "")
			start := hook("SubagentStart", id, actor, "")
			if tc.name == "duplicate-start" {
				hook("SubagentStart", id, actor, "")
			}
			*clock = clock.Add(2 * time.Hour)
			if tc.name != "no-pre" && tc.name != "direct" {
				hook("PreToolUse", id, actor, ready)
			}
			hook("SessionEnd", "", "", "")
			next := hook("SessionStart", "", "", "")
			if next.Run == original.Run || original.Run != start.Run {
				t.Fatal("session occurrence identity")
			}
			*clock = clock.Add(time.Hour)
			stop := ""
			switch tc.name {
			case "direct":
				stop = ready
			case "denied":
			case "failed":
				hook("PostToolUseFailure", id, actor, ready)
			case "late", "late-repeat":
				if tc.name == "late-repeat" {
					stop = ready
				}
			case "wrong-session":
				sid = "other-session"
				hook("PostToolUse", id, actor, ready)
				sid = "PRIVATE_SESSION"
			case "other-actor":
				hook("PostToolUse", id, "other", ready)
			case "malformed":
				hook("PostToolUse", id, actor, ready+ready)
			case "missing":
				hook("PostToolUse", id, actor, "")
			default:
				hook("PostToolUse", id, actor, ready)
				if tc.name == "post" && hook("PostToolUse", id, actor, ready).Status != "duplicate" {
					t.Fatal("delivery replay")
				}
				if tc.name == "both" {
					stop = ready
				}
				if tc.name == "conflict" {
					stop = redo
				}
				if tc.name == "conflicting-posts" {
					tool = "PRIVATE_TOOL2"
					hook("PreToolUse", id, actor, redo)
					hook("PostToolUse", id, actor, redo)
				}
			}
			end := hook("SubagentStop", id, actor, stop)
			if tc.name != "duplicate-start" && end.Run != original.Run {
				t.Fatal("continuation changed run")
			}
			if strings.HasPrefix(tc.name, "late") {
				hook("PostToolUse", id, actor, ready)
			}
			if tc.name == "duplicate-stop" {
				hook("SubagentStop", id, actor, ready)
			}
			if err := s.transaction(false, func(d *state, _ time.Time) (bool, error) {
				if got := d.Counters["attempts_with_receipt"]; got != int64(tc.receipts) {
					t.Fatalf("receipt count %d", got)
				}
				if tc.diagnostic == "conflict" && d.Counters["receipt_conflicts"] != 1 {
					t.Fatal("missing conflict diagnostic")
				}
				return false, nil
			}); err != nil {
				t.Fatal(err)
			}
			claims, points, durations, spans := 0, 0, 0, 0
			diag := false
			for _, b := range pending(t, s) {
				if bytes.Contains(b.Payload, []byte("PRIVATE_NOTE")) || bytes.Contains(b.Payload, []byte("PRIVATE_CHILD")) {
					t.Fatal("private fields leaked")
				}
				switch b.Signal {
				case "logs":
					req := new(logs.ExportLogsServiceRequest)
					if err := proto.Unmarshal(b.Payload, req); err != nil {
						t.Fatal(err)
					}
					for _, l := range req.ResourceLogs[0].ScopeLogs[0].LogRecords {
						attr := map[string]string{}
						for _, kv := range l.Attributes {
							attr[kv.Key] = kv.Value.GetStringValue()
						}
						if attr["nodrail.incomplete"] == tc.diagnostic || attr["nodrail.receipt.state"] == tc.diagnostic {
							diag = true
						}
						if tc.name == "hidden" && attr["nodrail.actor"] != "" {
							t.Fatal("hidden actor")
						}
						if l.EventName == "nodrail.record" {
							claims++
							if attr["nodrail.run"] != original.Run || attr["nodrail.stage"] != "verify" || attr["nodrail.attempt"] != attr["nodrail.stage.ref"] || len(l.SpanId) != 8 {
								t.Fatalf("bad receipt attribution %v", attr)
							}
						}
					}
				case "traces":
					req := new(traces.ExportTraceServiceRequest)
					if err := proto.Unmarshal(b.Payload, req); err != nil {
						t.Fatal(err)
					}
					span := req.ResourceSpans[0].ScopeSpans[0].Spans[0]
					if span.Name == "nodrail.attempt" {
						spans++
						if span.EndTimeUnixNano-span.StartTimeUnixNano != uint64(3*time.Hour) {
							t.Fatal("wrong elapsed time")
						}
					}
				case "metrics":
					req := new(metrics.ExportMetricsServiceRequest)
					if err := proto.Unmarshal(b.Payload, req); err != nil {
						t.Fatal(err)
					}
					for _, m := range req.ResourceMetrics[0].ScopeMetrics[0].Metrics {
						switch m.Name {
						case "sample.claims":
							points++
						case "sample.issues":
							if m.GetHistogram().DataPoints[0].GetSum() != 2 {
								t.Fatal("lost integer")
							}
						case "sample.elapsed":
							durations++
							if m.GetHistogram().DataPoints[0].GetSum() != 10800000 {
								t.Fatal("wrong milliseconds")
							}
						}
					}
				}
			}
			expected := 1
			if tc.name == "duplicate-start" {
				expected = 0
			}
			if claims != tc.receipts || points != tc.receipts || spans != expected || durations != expected || !diag {
				t.Fatalf("claims=%d points=%d spans=%d durations=%d diag=%v", claims, points, spans, durations, diag)
			}
		})
	}
}
