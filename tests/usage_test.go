package tests

import (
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

const usageRecipe = `version: 1
project: sample
modules: [claude-code]
export: {otlp: NODRAIL_OTLP_ENDPOINT}
stages:
  check: {}
  explore: {start: {agent: Explore}}
%s`

const usageSecret = "sk-Zq9Zq9Zq9Zq9Zq9Zq9Zq9"

// writeTranscript makes a synthetic file with one record per output count.
// Every free-text field holds the planted secret.
func writeTranscript(t *testing.T, agent string, outputs ...int) string {
	t.Helper()
	var text strings.Builder
	add := func(v map[string]any) {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		text.Write(append(b, '\n'))
	}
	for i, output := range outputs {
		add(map[string]any{"type": "user", "cwd": "/home/" + usageSecret, "message": map[string]any{"content": usageSecret + ` "usage"`}})
		add(map[string]any{"type": "assistant", "agentId": agent, "isSidechain": agent != "", "requestId": fmt.Sprintf("req_%s_%d_%s", agent, i, usageSecret),
			"timestamp": time.Now().UTC(), "gitBranch": usageSecret, "message": map[string]any{
				"id": usageSecret, "model": "claude-sample-1", "stop_reason": "end_turn",
				"content": []any{map[string]any{"type": "text", "text": usageSecret}},
				"usage":   map[string]any{"input_tokens": 1, "output_tokens": output, "cache_read_input_tokens": 10, "cache_creation_input_tokens": 100, "service_tier": usageSecret}}})
	}
	file := filepath.Join(t.TempDir(), usageSecret+".jsonl")
	if err := os.WriteFile(file, []byte(text.String()), 0600); err != nil {
		t.Fatal(err)
	}
	return file
}

// runUsage records one session that a script stage launched, with a subagent.
func runUsage(t *testing.T, bin, config string, env []string) {
	t.Helper()
	start := exec.Command(bin, "stage", "start", "check", "--config", config, "--actor", "runner", "--run", "r1", "--attempt", "a1")
	start.Env = env
	out, err := start.Output()
	if err != nil {
		t.Fatalf("stage start: %v %s", err, out)
	}
	traceparent := regexp.MustCompile(`00-[0-9a-f]{32}-[0-9a-f]{16}-01`).FindString(string(out))
	if traceparent == "" {
		t.Fatalf("no traceparent: %s", out)
	}
	host := append(env[:len(env):len(env)], "NODRAIL_TRACEPARENT="+traceparent)
	child := map[string]any{"agent_id": "a01", "agent_type": "Explore", "prompt_id": "p1"}
	failureHook(t, bin, "claude-code", host, "SessionStart", nil)
	failureHook(t, bin, "claude-code", host, "SubagentStart", child)
	child["agent_transcript_path"] = writeTranscript(t, "a01", 5, 6)
	child["transcript_path"] = writeTranscript(t, "", 999)
	child["last_assistant_message"] = "done"
	failureHook(t, bin, "claude-code", host, "SubagentStop", child)
	failureHook(t, bin, "claude-code", host, "Stop", map[string]any{"transcript_path": writeTranscript(t, "", 999)})
	failureHook(t, bin, "claude-code", host, "SessionEnd", map[string]any{"transcript_path": writeTranscript(t, "", 7)})
}

func usageOf(attrs []*commonv1.KeyValue) string {
	var found []string
	for _, name := range []string{"nodrail.usage.status", "nodrail.stage", "gen_ai.response.model"} {
		found = append(found, protoAttr(attrs, name).GetStringValue())
	}
	for _, name := range []string{"input_tokens", "output_tokens", "cache_read.input_tokens", "cache_write.input_tokens"} {
		found = append(found, fmt.Sprint(protoAttr(attrs, "gen_ai.usage."+name).GetIntValue()))
	}
	return strings.Join(found, " ")
}

func TestUsageOfSubagentAndLaunchedSession(t *testing.T) {
	bin := buildScriptCLI(t)
	receiver := new(scriptReceiver)
	server := httptest.NewServer(receiver)
	defer server.Close()
	config := writeRecipe(t, fmt.Sprintf(usageRecipe, "projection: {usage: true}\n"))
	env := operationEnv(t, config, t.TempDir(), filepath.Join(t.TempDir(), "state"), server.URL)
	runUsage(t, bin, config, env)
	waitDelivered(t, bin, config, env, 10)
	for event, want := range map[string]string{
		"nodrail.attempt.end": "complete explore claude-sample-1 222 11 20 200",
		"nodrail.session.end": "complete check claude-sample-1 111 7 10 100",
	} {
		records := logAttrs(receiver, event)
		if len(records) != 1 || usageOf(records[0]) != want {
			t.Errorf("%s: %d records, %v", event, len(records), records)
		}
	}
	for name, want := range map[string]string{"nodrail.attempt": "complete explore claude-sample-1 222 11 20 200", "nodrail.session": "complete check claude-sample-1 111 7 10 100"} {
		if spans := spanAttrs(receiver, name); len(spans) != 1 || usageOf(spans[0]) != want {
			t.Errorf("%s span: %v", name, spans)
		}
	}
	for _, a := range logAttrs(receiver, "nodrail.turn.end") {
		if protoAttr(a, "nodrail.usage.status") != nil {
			t.Errorf("turn carries usage: %v", a)
		}
	}
	got := map[string]float64{}
	receiver.mu.Lock()
	for _, req := range receiver.metrics {
		for _, resource := range req.ResourceMetrics {
			for _, scope := range resource.ScopeMetrics {
				for _, m := range scope.Metrics {
					for _, p := range m.GetSum().GetDataPoints() {
						got[m.Name+" "+protoAttr(p.Attributes, "nodrail.stage").GetStringValue()+" "+protoAttr(p.Attributes, "nodrail.usage.type").GetStringValue()] += p.GetAsDouble()
					}
				}
			}
		}
	}
	receiver.mu.Unlock()
	if want := "map[nodrail.usage.tokens check cache_read:10 nodrail.usage.tokens check cache_write:100 nodrail.usage.tokens check output:7 nodrail.usage.tokens check uncached_input:1 nodrail.usage.tokens explore cache_read:20 nodrail.usage.tokens explore cache_write:200 nodrail.usage.tokens explore output:11 nodrail.usage.tokens explore uncached_input:2]"; fmt.Sprint(got) != want {
		t.Errorf("metric: %v", got)
	}
	if strings.Contains(string(receiver.allBytes()), usageSecret) {
		t.Error("planted secret reached the receiver")
	}
	explained := exec.Command(bin, "explain", "--config", config)
	explained.Env = env
	if out, err := explained.CombinedOutput(); err != nil || !regexp.MustCompile(`"project_usage":\s*true`).Match(out) {
		t.Errorf("explain hides the option: %v %s", err, out)
	}
}

func TestUsageDefaultOff(t *testing.T) {
	bin := buildScriptCLI(t)
	receiver := new(scriptReceiver)
	server := httptest.NewServer(receiver)
	defer server.Close()
	config := writeRecipe(t, fmt.Sprintf(usageRecipe, ""))
	env := operationEnv(t, config, t.TempDir(), filepath.Join(t.TempDir(), "state"), server.URL)
	runUsage(t, bin, config, env)
	waitDelivered(t, bin, config, env, 8)
	if len(logAttrs(receiver, "nodrail.session.end")) != 1 || len(spanAttrs(receiver, "nodrail.attempt")) != 1 {
		t.Fatal("the run was not recorded")
	}
	for _, text := range []string{"usage", "claude-sample-1", usageSecret} {
		if strings.Contains(string(receiver.allBytes()), text) {
			t.Errorf("%q exported without opt-in", text)
		}
	}
}

// While the receiver is down, everything admitted stays in the local state.
func TestUsageStateHasNoTranscriptText(t *testing.T) {
	bin := buildScriptCLI(t)
	server := httptest.NewServer(http.NotFoundHandler())
	endpoint := server.URL
	server.Close()
	config := writeRecipe(t, fmt.Sprintf(usageRecipe, "projection: {usage: true}\n"))
	state := filepath.Join(t.TempDir(), "state")
	env := operationEnv(t, config, t.TempDir(), state, endpoint)
	runUsage(t, bin, config, env)
	seen := localState(t, bin, config, env, state)
	// The first check proves that queued content is readable here.
	if !strings.Contains(seen, "gen_ai.usage.output_tokens") {
		t.Fatal("queued usage not found")
	}
	if strings.Contains(seen, usageSecret) || strings.Contains(seen, ".jsonl") {
		t.Fatal("transcript text or path reached local state")
	}
}

// localState returns every state file once the sender has stopped, with
// queued payloads decoded.
func localState(t *testing.T, bin, config string, env []string, state string) string {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for {
		s := operationStatus(t, bin, config, env)
		if s["inbox_pending"] == float64(0) && s["draining"] == false {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("inbox was not drained: %v", s)
		}
		time.Sleep(20 * time.Millisecond)
	}
	var seen strings.Builder
	err := filepath.WalkDir(state, func(file string, entry os.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		b, err := os.ReadFile(file)
		if os.IsNotExist(err) {
			return nil
		}
		seen.Write(b)
		for _, part := range encoded.FindAll(b, -1) {
			if raw, e := base64.StdEncoding.DecodeString(string(part)); e == nil {
				seen.Write(raw)
			}
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return seen.String()
}
