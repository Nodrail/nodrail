package tests

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	tracev1 "go.opentelemetry.io/proto/otlp/trace/v1"
)

func TestSessionParentContext(t *testing.T) {
	const (
		traceA, spanA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa"
		traceB, spanB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bbbbbbbbbbbbbbbb"
		parentA       = "00-" + traceA + "-" + spanA + "-01"
		parentB       = "00-" + traceB + "-" + spanB + "-00"
	)
	// Each step runs a whole session occurrence with one tool and one subagent.
	type step struct {
		session, context, trace, parent string
		flags                           uint32
		compact                         bool
	}
	linked := step{session: "s1", context: parentA, trace: traceA, parent: spanA, flags: 1}
	other := linked
	other.session = "s2"
	compacted := linked
	compacted.compact = true
	moved := step{session: "s1", context: parentB, trace: traceB, parent: spanB}
	root := func(context string) step { return step{session: "s1", context: context, flags: 1} }
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	for _, tc := range []struct {
		name, host string
		steps      []step
	}{
		{"linked", "claude-code", []step{linked}},
		{"linked codex", "codex", []step{linked}},
		{"absent", "claude-code", []step{root("")}},
		{"malformed", "claude-code", []step{root("not-a-context")}},
		{"zero trace", "claude-code", []step{root("00-" + strings.Repeat("0", 32) + "-" + spanA + "-01")}},
		{"shared parent", "claude-code", []step{linked, other}},
		{"compaction", "claude-code", []step{compacted}},
		{"resume", "claude-code", []step{linked, linked, moved, root("")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			receiver := new(scriptReceiver)
			server := httptest.NewServer(receiver)
			defer server.Close()
			cwd := t.TempDir()
			base := operationEnv(t, config, cwd, filepath.Join(t.TempDir(), "state"), server.URL)
			sent := 0
			for i, step := range tc.steps {
				env := replaceEnv(base, "NODRAIL_TRACEPARENT", step.context)
				hook := func(event string, fields ...string) {
					payload := map[string]string{"hook_event_name": event, "session_id": step.session, "cwd": cwd}
					for n := 0; n < len(fields); n += 2 {
						payload[fields[n]] = fields[n+1]
					}
					raw, _ := json.Marshal(payload)
					runHookProcess(t, bin, tc.host, env, string(raw))
					sent++
				}
				agent := []string{"agent_id", fmt.Sprintf("agent-%d", i), "agent_type", "maker"}
				tool := []string{"tool_use_id", fmt.Sprintf("tool-%d", i), "tool_name", "Bash"}
				hook("SessionStart")
				hook("SubagentStart", agent...)
				hook("PreToolUse", tool...)
				if step.compact {
					hook("SessionStart")
				}
				hook("PostToolUse", tool...)
				hook("SubagentStop", agent...)
				hook("SessionEnd")
			}
			status := waitDelivered(t, bin, config, base, int64(sent))
			counters := status["counters"].(map[string]any)
			if counters["accepted"] != float64(sent) || counters["rejected"] != nil && counters["rejected"] != float64(0) {
				t.Fatalf("sent %d, counters %v", sent, counters)
			}
			var sessions, children []*tracev1.Span
			receiver.mu.Lock()
			defer receiver.mu.Unlock()
			for _, req := range receiver.traces {
				for _, resource := range req.ResourceSpans {
					for _, scope := range resource.ScopeSpans {
						for _, span := range scope.Spans {
							if strings.Contains(span.Name, "session") {
								sessions = append(sessions, span)
							} else {
								children = append(children, span)
							}
						}
					}
				}
			}
			sort.Slice(sessions, func(i, j int) bool { return sessions[i].StartTimeUnixNano < sessions[j].StartTimeUnixNano })
			sort.Slice(children, func(i, j int) bool { return children[i].StartTimeUnixNano < children[j].StartTimeUnixNano })
			if len(sessions) != len(tc.steps) || len(children) != 2*len(tc.steps) {
				t.Fatalf("got %d sessions and %d children", len(sessions), len(children))
			}
			for i, step := range tc.steps {
				session := sessions[i]
				trace := hex.EncodeToString(session.TraceId)
				caller, kind := protoAttr(session.Attributes, "nodrail.caller").GetStringValue(), protoAttr(session.Attributes, "nodrail.parent.kind").GetStringValue()
				if step.trace == "" {
					if trace == traceA || trace == traceB || len(session.ParentSpanId) != 0 || caller != "root" || kind != "" {
						t.Fatalf("step %d is not a root: %v", i, session)
					}
				} else if trace != step.trace || hex.EncodeToString(session.ParentSpanId) != step.parent || caller != "explicit" || kind != "remote" {
					t.Fatalf("step %d is not linked: %v", i, session)
				}
				if session.Flags != step.flags {
					t.Fatalf("step %d flags %d", i, session.Flags)
				}
				for _, child := range children[2*i : 2*i+2] {
					// Children opened before compaction keep the earlier session span.
					sameParent := string(child.ParentSpanId) == string(session.SpanId)
					if hex.EncodeToString(child.TraceId) != trace || child.Flags != step.flags || sameParent == step.compact {
						t.Fatalf("step %d child left its session: %v", i, child)
					}
				}
			}
		})
	}
}
