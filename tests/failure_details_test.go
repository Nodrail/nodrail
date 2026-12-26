package tests

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	commonv1 "go.opentelemetry.io/proto/otlp/common/v1"
)

const failureRecipe = `version: 1
project: sample
modules: [claude-code, codex]
export: {otlp: NODRAIL_OTLP_ENDPOINT}
projection: {failures: true, native_ids: true}
observations:
  tool.failures: {kind: counter, from: "@tool_failure", by: [error.type]}
`

var failureAttrs = []string{"error.type", "process.exit.code", "nodrail.tool.program", "session.id", "gen_ai.tool.call.id"}

func failureHook(t *testing.T, bin, host string, env []string, event string, fields map[string]any) {
	t.Helper()
	cwd := ""
	for _, v := range env {
		if root, ok := strings.CutPrefix(v, "NODRAIL_ROOT="); ok {
			cwd = root
		}
	}
	payload := map[string]any{"hook_event_name": event, "session_id": "session-one", "cwd": cwd}
	for k, v := range fields {
		payload[k] = v
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	runHookProcess(t, bin, host, env, string(raw))
}

func logAttrs(r *scriptReceiver, event string) (found [][]*commonv1.KeyValue) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, req := range r.logs {
		for _, resource := range req.ResourceLogs {
			for _, scope := range resource.ScopeLogs {
				for _, record := range scope.LogRecords {
					if record.EventName == event {
						found = append(found, record.Attributes)
					}
				}
			}
		}
	}
	return
}

func spanAttrs(r *scriptReceiver, name string) (found [][]*commonv1.KeyValue) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, req := range r.traces {
		for _, resource := range req.ResourceSpans {
			for _, scope := range resource.ScopeSpans {
				for _, span := range scope.Spans {
					if span.Name == name {
						found = append(found, span.Attributes)
					}
				}
			}
		}
	}
	return
}

func writeRecipe(t *testing.T, text string) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "nodrail.yaml")
	if err := os.WriteFile(file, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	return file
}

// One session with a failed shell command, a failed read and a tool that works.
func runFailures(t *testing.T, bin string, env []string, secret string) {
	t.Helper()
	call := func(id, tool string, input any, result string) {
		fields := map[string]any{"tool_use_id": id, "tool_name": tool, "tool_input": input}
		failureHook(t, bin, "claude-code", env, "PreToolUse", fields)
		if result == "" {
			fields["tool_response"] = secret
			failureHook(t, bin, "claude-code", env, "PostToolUse", fields)
			return
		}
		fields["error"], fields["is_interrupt"] = result, false
		failureHook(t, bin, "claude-code", env, "PostToolUseFailure", fields)
	}
	failureHook(t, bin, "claude-code", env, "SessionStart", nil)
	call("toolu_1", "Bash", map[string]any{"command": "TOKEN=" + secret + " /home/" + secret + "/npm test --key " + secret}, "Exit code 2\n"+secret)
	call("toolu_2", "Read", map[string]any{"file_path": "/home/" + secret}, "ENOENT: no such file, open '/home/"+secret+"'")
	call("toolu_3", "Bash", map[string]any{"command": secret}, "Exit code 1\n"+strings.Repeat(secret+"\n", 5000))
	call("toolu_4", "Bash", map[string]any{"command": "git status " + secret}, "")
	failureHook(t, bin, "claude-code", env, "SessionEnd", nil)
}

func TestFailureDetailsAndNativeIDs(t *testing.T) {
	bin := buildScriptCLI(t)
	secret := "sk-" + strings.Repeat("Zq9", 11)
	receiver := new(scriptReceiver)
	server := httptest.NewServer(receiver)
	defer server.Close()
	config := writeRecipe(t, failureRecipe)
	state := filepath.Join(t.TempDir(), "state")
	env := operationEnv(t, config, t.TempDir(), state, server.URL)
	runFailures(t, bin, env, secret)
	status := waitDelivered(t, bin, config, env, 10)
	if status["pending"] != float64(0) {
		t.Fatalf("not delivered: %v", status)
	}

	want := map[string][3]any{
		"toolu_1": {"non_zero_exit", int64(2), "npm"},
		"toolu_2": {"not_found", nil, nil},
		"toolu_3": {"non_zero_exit", int64(1), nil},
		"toolu_4": {nil, nil, nil},
	}
	check := func(kind string, records [][]*commonv1.KeyValue) {
		t.Helper()
		if len(records) != len(want) {
			t.Fatalf("%s: got %d records", kind, len(records))
		}
		for _, a := range records {
			id := protoAttr(a, "gen_ai.tool.call.id").GetStringValue()
			expected, ok := want[id]
			if !ok || protoAttr(a, "session.id").GetStringValue() != "session-one" {
				t.Fatalf("%s: wrong native ids: %v", kind, a)
			}
			if opaque := protoAttr(a, "nodrail.tool.id").GetStringValue(); opaque == "" || opaque == id {
				t.Fatalf("%s: opaque id changed: %v", kind, a)
			}
			for i, name := range failureAttrs[:3] {
				var got any
				if v := protoAttr(a, name); v != nil {
					if got = v.GetStringValue(); name == "process.exit.code" {
						got = v.GetIntValue()
					}
				}
				if got != expected[i] {
					t.Errorf("%s %s %s = %v, want %v", kind, id, name, got, expected[i])
				}
			}
		}
	}
	check("log", logAttrs(receiver, "nodrail.tool.end"))
	check("span", spanAttrs(receiver, "nodrail.tool"))
	total := receiver.metricSummary()["tool.failures"]
	if total.Sum != 3 || total.Labels["non_zero_exit"] != 2 || total.Labels["not_found"] != 1 {
		t.Fatalf("failure counter: %+v", total)
	}
	for _, a := range logAttrs(receiver, "nodrail.session.start") {
		if protoAttr(a, "session.id").GetStringValue() != "session-one" || protoAttr(a, "gen_ai.tool.call.id") != nil {
			t.Fatalf("session ids: %v", a)
		}
	}
	if bytes.Contains(receiver.allBytes(), []byte(secret)) {
		t.Fatal("planted secret reached the receiver")
	}
	explained := exec.Command(bin, "explain", "--config", config)
	explained.Env = env
	out, err := explained.CombinedOutput()
	if err != nil || !regexp.MustCompile(`"project_failures":\s*true`).Match(out) || !regexp.MustCompile(`"project_native_ids":\s*true`).Match(out) {
		t.Fatalf("explain hides the opt-ins: %v %s", err, out)
	}
}

var encoded = regexp.MustCompile(`[A-Za-z0-9+/]{16,}={0,2}`)

// While the receiver is down, everything admitted stays in the local queue.
func TestFailureDetailsQueueHasNoSecrets(t *testing.T) {
	bin := buildScriptCLI(t)
	secret := "sk-" + strings.Repeat("Zq9", 11)
	server := httptest.NewServer(http.NotFoundHandler())
	endpoint := server.URL
	server.Close()
	config := writeRecipe(t, failureRecipe)
	state := filepath.Join(t.TempDir(), "state")
	env := operationEnv(t, config, t.TempDir(), state, endpoint)
	runFailures(t, bin, env, secret)
	deadline := time.Now().Add(8 * time.Second)
	var status map[string]any
	for time.Now().Before(deadline) {
		if status = operationStatus(t, bin, config, env); status["inbox_pending"] == float64(0) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	seen := fmt.Sprint(status)
	err := filepath.Walk(state, func(file string, info os.FileInfo, err error) error {
		if err != nil || !info.Mode().IsRegular() {
			return err
		}
		b, err := os.ReadFile(file)
		if os.IsNotExist(err) {
			return nil
		}
		seen += string(b)
		for _, part := range encoded.FindAll(b, -1) {
			if raw, e := base64.StdEncoding.DecodeString(string(part)); e == nil {
				seen += string(raw)
			}
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	// The first check proves that queued content is readable here.
	if !strings.Contains(seen, "non_zero_exit") || !strings.Contains(seen, "toolu_1") {
		t.Fatalf("queued details not found, status %v", status)
	}
	if strings.Contains(seen, secret) {
		t.Fatal("planted secret reached local state")
	}
}

func TestFailureDetailsDefaultOff(t *testing.T) {
	bin := buildScriptCLI(t)
	receiver := new(scriptReceiver)
	server := httptest.NewServer(receiver)
	defer server.Close()
	config := writeRecipe(t, "version: 1\nproject: sample\nmodules: [claude-code]\nexport: {otlp: NODRAIL_OTLP_ENDPOINT}\n")
	env := operationEnv(t, config, t.TempDir(), filepath.Join(t.TempDir(), "state"), server.URL)
	runFailures(t, bin, env, "planted-value")
	waitDelivered(t, bin, config, env, 10)
	records := append(logAttrs(receiver, "nodrail.tool.end"), spanAttrs(receiver, "nodrail.tool")...)
	if len(records) != 8 {
		t.Fatalf("got %d records", len(records))
	}
	for _, a := range records {
		for _, name := range failureAttrs {
			if protoAttr(a, name) != nil {
				t.Errorf("%s exported without opt-in", name)
			}
		}
	}
	for _, text := range []string{"session-one", "toolu_1", "planted-value", "npm"} {
		if bytes.Contains(receiver.allBytes(), []byte(text)) {
			t.Errorf("%q exported without opt-in", text)
		}
	}
}

func TestNativeIDsForOtherProducers(t *testing.T) {
	bin := buildScriptCLI(t)
	receiver := new(scriptReceiver)
	server := httptest.NewServer(receiver)
	defer server.Close()
	config := writeRecipe(t, failureRecipe)
	env := operationEnv(t, config, t.TempDir(), filepath.Join(t.TempDir(), "state"), server.URL)
	tool := map[string]any{"tool_use_id": "call_1", "tool_name": "Bash", "tool_input": map[string]any{"command": "npm test"}, "tool_response": "Exit code 1"}
	failureHook(t, bin, "codex", env, "PreToolUse", tool)
	failureHook(t, bin, "codex", env, "PostToolUse", tool)
	runRecord(t, bin, config, env, `{"op":"start","at":"2026-01-01T00:00:00Z","id":"e1","run":"script-run","actor":"worker","attempt":"a1"}`+"\n")
	waitDelivered(t, bin, config, env, 3)
	ends := logAttrs(receiver, "nodrail.tool.end")
	if len(ends) != 1 || protoAttr(ends[0], "gen_ai.tool.call.id").GetStringValue() != "call_1" || protoAttr(ends[0], "session.id").GetStringValue() != "session-one" {
		t.Fatalf("codex ids: %v", ends)
	}
	for _, name := range failureAttrs[:3] {
		if protoAttr(ends[0], name) != nil {
			t.Errorf("codex reports no failure, got %s", name)
		}
	}
	starts := logAttrs(receiver, "nodrail.attempt.start")
	if len(starts) != 1 || protoAttr(starts[0], "session.id") != nil || bytes.Contains(receiver.allBytes(), []byte("script-run")) {
		t.Fatalf("script run exported a native id: %v", starts)
	}
}

func TestProjectionErrorsNameTheOption(t *testing.T) {
	bin := buildScriptCLI(t)
	for option, want := range map[string]string{"failures: full": "projection.failures", "native_ids: 1": "projection.native_ids", "usage: tokens": "projection.usage", "failure: true": "projection"} {
		config := writeRecipe(t, "version: 1\nproject: sample\nmodules: [claude-code]\nexport: {otlp: NODRAIL_OTLP_ENDPOINT}\nprojection: {"+option+"}\n")
		out, err := exec.Command(bin, "validate", "--config", config).CombinedOutput()
		if err == nil || !strings.Contains(string(out), want) {
			t.Errorf("%s: %v %s", option, err, out)
		}
		t.Logf("%s: %s", option, out)
	}
}
