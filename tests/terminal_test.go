package tests

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestTerminalReceiptIntegrity(t *testing.T) {
	bin := buildScriptCLI(t)
	for _, host := range []string{"claude-code", "codex"} {
		for _, names := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/names=%t", host, names), func(t *testing.T) {
				root := t.TempDir()
				config := writeFixtureConfig(t, "nodrail.yaml")
				raw, err := os.ReadFile(config)
				if err != nil {
					t.Fatal(err)
				}
				if !names {
					raw = bytes.Replace(raw, []byte("names: true"), []byte("names: false"), 1)
				}
				raw = append(raw, []byte("\nstages:\n  build:\n    start: {agent: maker}\n  check:\n    start: {agent: tester}\n")...)
				if err = os.WriteFile(config, raw, 0600); err != nil {
					t.Fatal(err)
				}
				r := new(scriptReceiver)
				srv := httptest.NewServer(r)
				defer srv.Close()
				env := operationEnv(t, config, root, filepath.Join(t.TempDir(), "state"), srv.URL)
				emit := func(event, id, role string) {
					t.Helper()
					v := map[string]string{"hook_event_name": event, "session_id": "same", "turn_id": "turn", "cwd": root, "agent_id": id, "agent_type": role}
					if event == "SubagentStop" && role == "maker" {
						v["last_assistant_message"] = "```nodrail-receipt\n{\"decision\":\"ready\",\"issues\":1}\n```"
					}
					body, _ := json.Marshal(v)
					runHookProcess(t, bin, host, env, string(body))
				}
				emit("SessionStart", "", "")
				emit("SubagentStart", "legit", "maker")
				emit("SubagentStop", "legit", "maker")
				emit("SubagentStop", "legit", "maker")
				emit("SubagentStop", "missing", "maker")
				emit("SubagentStart", "check", "tester")
				emit("SubagentStop", "check", "maker")
				emit("SubagentStop", "check", "tester")
				// A mismatched post must leave the right call open. Check
				// state before a corrected post with the same host ID.
				tool := func(event, name string) {
					v := map[string]string{"hook_event_name": event, "session_id": "same", "turn_id": "turn", "cwd": root, "tool_use_id": "tool", "tool_name": name}
					body, _ := json.Marshal(v)
					runHookProcess(t, bin, host, env, string(body))
				}
				tool("PreToolUse", "Read")
				tool("PostToolUse", "Write")
				if got := waitInbox(t, bin, config, env)["active_intervals"]; got != float64(2) {
					t.Errorf("contradictory post closed a tool: %v", got)
				}
				tool("PostToolUse", "Read")
				waitForDrain(t, bin, config, env)
				status := operationStatus(t, bin, config, env)
				counts := status["counters"].(map[string]any)
				unmatched := float64(2)
				if host == "claude-code" {
					unmatched++ // no turn identifier for duplicate-stop deduplication
				}
				if counts["unmatched_receipts"] != unmatched || status["active_intervals"] != float64(1) {
					t.Errorf("wrong unmatched count or dangling tool: %v", status)
				}
				if counts["attempts_with_receipt"] != float64(1) || counts["stages_completed"] != float64(2) {
					t.Errorf("wrong coverage %v", counts)
				}
				totals := r.metricSummary()
				if got := totals["sample.claims"].Sum; got != 1 {
					t.Errorf("one matched receipt, got %.0f claims", got)
				}
				r.mu.Lock()
				defer r.mu.Unlock()
				records := 0
				for _, q := range r.logs {
					for _, res := range q.ResourceLogs {
						for _, scope := range res.ScopeLogs {
							for _, l := range scope.LogRecords {
								if l.EventName == "nodrail.record" {
									records++
									if stage := protoAttr(l.Attributes, "nodrail.stage").GetStringValue(); stage != "build" {
										t.Errorf("unexpected receipt on stage %q", stage)
									}
								}
							}
						}
					}
				}
				if records != 1 {
					t.Errorf("got %d terminal receipts", records)
				}
			})
		}
	}
}
