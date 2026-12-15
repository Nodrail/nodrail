package tests

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	common "go.opentelemetry.io/proto/otlp/common/v1"
)

// After the last hook exits another sender may already have drained its
// entry while the elected worker still owns the inbox lock. Wait for that
// handoff before checking the queue or walking and removing its directory.
func waitForPackagedDrain(t *testing.T, dir, bin, config string, env []string) {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(dir, "*", "inbox.drain"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("expected one packaged inbox: %v %v", matches, err)
	}
	f, err := os.Open(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	deadline := time.Now().Add(8 * time.Second)
	for {
		err = unix.Flock(int(f.Fd()), unix.LOCK_SH|unix.LOCK_NB)
		if err == nil {
			break
		}
		if err != unix.EWOULDBLOCK || time.Now().After(deadline) {
			t.Fatalf("inbox handoff: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	waitForDrain(t, bin, config, env)
}

// Each input crosses the packaged shell command, private state and OTLP
// transport. Check the decoded events in FIFO order independently of spans.
func exerciseStageHooks(t *testing.T, host, plugin string, commands map[string]string) {
	root := t.TempDir()
	config := filepath.Join(root, "nodrail.yaml")
	raw, err := os.ReadFile("../examples/stages/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(config, bytes.Replace(raw, []byte("names: true"), []byte("names: false"), 1), 0600); err != nil {
		t.Fatal(err)
	}
	r := new(scriptReceiver)
	srv := httptest.NewServer(r)
	defer srv.Close()
	state := filepath.Join(t.TempDir(), "state")
	env := []string{"PATH=" + os.Getenv("PATH"), "NODRAIL_CONFIG=" + config, "NODRAIL_ROOT=" + root, "NODRAIL_STATE_DIR=" + state, "NODRAIL_OTLP_ENDPOINT=" + srv.URL, variableName(host) + "=" + plugin}
	type want struct {
		stage, ref string
		inherited  bool
	}
	none := want{}
	implement := want{"implement", "i", false}
	verify := want{"verify", "v", false}
	review := want{"review", "r", false}
	var expected []want
	emit := func(event, id, role, tool, name string, stages ...want) {
		t.Helper()
		v := map[string]any{"hook_event_name": event, "session_id": "CANARY_SESSION", "cwd": root, "turn_id": "t1"}
		if event == "UserPromptExpansion" {
			v["expansion_type"] = "slash_command"
			v["command_name"] = name
			v["prompt"] = "CANARY_PROMPT"
			v["command_args"] = "CANARY_ARGS"
		}
		if id != "" {
			v["agent_id"] = id
			v["agent_type"] = role
		}
		if tool != "" {
			v["tool_use_id"] = tool
			v["tool_name"] = name
			v["tool_input"] = map[string]string{"skill": "run-tests", "args": "CANARY_ARGS", "command": "CANARY_COMMAND"}
		}
		if event == "SubagentStop" && role == "reviewer" {
			v["last_assistant_message"] = "CANARY_BODY\n\x60\x60\x60nodrail-receipt\n{\"verdict\":\"ready\"}\n\x60\x60\x60"
		}
		body, e := json.Marshal(v)
		if e != nil {
			t.Fatal(e)
		}
		if commands[event] == "" {
			t.Fatalf("missing packaged command %s", event)
		}
		cmd := exec.Command("sh", "-c", commands[event])
		cmd.Dir, cmd.Env, cmd.Stdin = root, env, bytes.NewReader(body)
		if out, e := cmd.CombinedOutput(); e != nil || string(out) != "{}\n" {
			t.Fatalf("%s: %v %q", event, e, out)
		}
		expected = append(expected, stages...)
	}
	emit("SessionStart", "", "", "", "", none)
	if host == "claude-code" {
		emit("UserPromptExpansion", "", "", "", "code-review", want{"review", "typed", false})
		emit("UserPromptExpansion", "", "", "", "undeclared")
	}
	// One agent, two directly matched tools, a replay and an unrelated tool.
	emit("PreToolUse", "", "", "patch", "apply_patch", implement)
	emit("PreToolUse", "", "", "patch", "apply_patch")
	// A conflicting start shares a tool ID but has a different stage.
	// Even when names are hidden, this is a conflict, not a replay.
	emit("PreToolUse", "", "", "patch", "RunTests")
	emit("PostToolUse", "", "", "patch", "apply_patch", implement)
	emit("PreToolUse", "", "", "tests", "RunTests", verify)
	emit("PostToolUse", "", "", "tests", "RunTests", verify)
	skill := none
	end := "PostToolUse"
	if host == "claude-code" {
		skill = want{"verify", "skill", false}
		end = "PostToolUseFailure"
	}
	emit("PreToolUse", "", "", "skill", "Skill", skill)
	emit(end, "", "", "skill", "Skill", skill)
	emit("PreToolUse", "", "", "free", "Bash", none)
	emit("PostToolUse", "", "", "free", "Bash", none)
	// Overlap two delegated attempts. No timestamp-based ownership.
	emit("SubagentStart", "a", "reviewer", "", "", review)
	emit("SubagentStart", "b", "tester", "", "", want{"verify", "b", false})
	emit("PreToolUse", "", "", "unknown", "Read", none)
	emit("PostToolUse", "", "", "unknown", "Read", none)
	who := ""
	owner := none
	if host == "claude-code" {
		who = "a"
		owner = want{"review", "r", true}
	}
	emit("PreToolUse", who, "reviewer", "nested", "Read", owner)
	emit("PreToolUse", who, "reviewer", "direct", "RunTests", want{"verify", "direct", false})
	emit("PostToolUse", who, "reviewer", "direct", "RunTests", want{"verify", "direct", false})
	emit("SubagentStop", "b", "tester", "", "", want{"verify", "b", false})
	emit("SubagentStop", "a", "reviewer", "", "", review, review)
	emit("PostToolUse", who, "reviewer", "nested", "Read", owner)
	emit("PostToolUse", "", "", "orphan", "RunTests", none)
	emit("PreToolUse", "", "", "unfinished", "RunTests", want{"verify", "open", false})
	emit("SessionEnd", "", "", "", "", none)
	bin := filepath.Join(plugin, "bin", "nodrail")
	waitForPackagedDrain(t, state, bin, config, env)
	counts := operationStatus(t, bin, config, env)["counters"].(map[string]any)
	if counts["duplicate"] != float64(1) || counts["rejected"] != float64(1) {
		t.Errorf("replay/conflict counters: %v", counts)
	}
	if bytes.Contains(r.allBytes(), []byte("CANARY")) {
		t.Fatal("private text on wire")
	}
	if err := filepath.Walk(state, func(p string, f os.FileInfo, e error) error {
		if e != nil {
			return e
		}
		if f.Mode().IsRegular() {
			b, e := os.ReadFile(p)
			if e != nil {
				return e
			}
			if bytes.Contains(b, []byte("CANARY")) {
				t.Fatal("private text persisted")
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	check := func(attrs []*common.KeyValue) want {
		return want{protoAttr(attrs, "nodrail.stage").GetStringValue(), protoAttr(attrs, "nodrail.stage.ref").GetStringValue(), protoAttr(attrs, "nodrail.stage.inherited").GetBoolValue()}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	refs := map[string]string{}
	bySpan := map[string]want{}
	i, receipts, spans := 0, 0, 0
	for _, req := range r.logs {
		for _, res := range req.ResourceLogs {
			for _, scope := range res.ScopeLogs {
				for _, l := range scope.LogRecords {
					if i >= len(expected) {
						t.Fatalf("unexpected event %s", l.EventName)
					}
					got, w := check(l.Attributes), expected[i]
					i++
					if w.ref != "" {
						if got.ref == "" {
							t.Fatalf("event %d: missing reference", i)
						}
						if refs[w.ref] == "" {
							for _, old := range refs {
								if old == got.ref {
									t.Fatal("distinct stage occurrences collapsed")
								}
							}
							refs[w.ref] = got.ref
						}
						w.ref = refs[w.ref]
					}
					if got != w {
						t.Fatalf("event %d %s: got %+v want %+v", i, l.EventName, got, w)
					}
					if protoAttr(l.Attributes, "nodrail.class").GetStringValue() == "receipt" {
						receipts++
						if got.ref != refs["r"] || protoAttr(l.Attributes, "nodrail.provenance").GetStringValue() != "agent" {
							t.Fatal("misattributed receipt")
						}
					}
					if len(l.SpanId) > 0 {
						bySpan[string(l.SpanId)] = got
					}
				}
			}
		}
	}
	for _, req := range r.traces {
		for _, res := range req.ResourceSpans {
			for _, scope := range res.ScopeSpans {
				for _, s := range scope.Spans {
					got := check(s.Attributes)
					if w, ok := bySpan[string(s.SpanId)]; !ok || got != w || got.ref == refs["open"] {
						t.Fatalf("incorrect span %s %+v", s.Name, got)
					}
					spans++
				}
			}
		}
	}
	if i != len(expected) || receipts != 1 || spans != 10 {
		t.Fatalf("logs=%d/%d receipts=%d spans=%d", i, len(expected), receipts, spans)
	}
	t.Logf("%s stages: logs=%d occurrences=%d spans=%d receipts=%d; orphan and unfinished tool produced no span", host, i, len(refs), spans, receipts)
}
