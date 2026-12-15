package tests

import (
	"bytes"
	"encoding/json"
	"fmt"
	trace "go.opentelemetry.io/proto/otlp/trace/v1"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstrumentCommands(t *testing.T) {
	bin := buildScriptCLI(t)
	cfg, err := filepath.Abs("../examples/stages/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	r := new(scriptReceiver)
	srv := httptest.NewServer(r)
	defer srv.Close()
	base := []string{"NODRAIL_OTLP_ENDPOINT=" + srv.URL, "NODRAIL_CONFIG=" + cfg, "NODRAIL_ACTOR=worker", "NODRAIL_STATE_DIR=" + filepath.Join(t.TempDir(), "state")}
	call := func(env []string, body, fail string, args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, args...)
		cmd.Env = env
		cmd.Stdin = strings.NewReader(body)
		out, err := cmd.CombinedOutput()
		if fail != "" {
			first, detail, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
			if exitStatus(err) != 2 || first != fail || bytes.Contains(out, []byte("CANARY")) {
				t.Fatalf("%v: expected %s, got %v %q", args, fail, err, out)
			}
			if fail != "invalid_arguments" && !strings.HasPrefix(detail, "Hint: ") {
				t.Fatalf("missing guidance for %s: %q", fail, out)
			}
			return nil
		}
		var result map[string]any
		if err != nil || json.Unmarshal(out, &result) != nil {
			t.Fatalf("%v: %v %s", args, err, out)
		}
		return result
	}
	call(base, "", "invalid_parent", "stage", "start", "review", "--parent", "absent")
	call(base, "", "parent_not_open", "stage", "start", "review", "--parent", "absent", "--run", "r")
	call(base, "", "invalid_arguments", "stage", "run", "review")
	root := call(base, "", "", "stage", "start", "handoff", "--config", cfg)
	ids := root["context"].(map[string]any)
	run, id := ids["run"].(string), ids["attempt"].(string)
	parent := root["traceparent"].(string)
	if run == "" || id == "" || len(parent) != 55 {
		t.Fatal("missing explicit context")
	}
	env := append(base, "NODRAIL_RUN="+run, "NODRAIL_ATTEMPT="+id)
	child := call(env, "", "", "stage", "start", "review", "--parent", id)
	childID := child["context"].(map[string]any)["attempt"].(string)
	if childID == id || child["traceparent"] == parent {
		t.Fatal("child reused caller context")
	}
	target := replaceEnv(env, "NODRAIL_ATTEMPT", childID)
	call(target, "", "stage_mismatch", "stage", "end", "verify")
	call(target, "", "invalid_receipt", "receipt", "suite", "--data", `{"result":"pass"}`)
	call(target, `{"verdict":"CANARY","verdict":"ready"}`, "duplicate_json_key", "receipt", "assessment")
	call(target, `{"verdict":"ready"}`, "", "receipt", "assessment")
	call(target, "", "", "receipt", "assessment", "--data", `{"verdict":"redo"}`)
	call(target, "", "", "stage", "end", "review")
	call(target, `{"verdict":"ready"}`, "stage_not_open", "receipt", "assessment")
	call(target, "", "stage_not_open", "stage", "end", "review")
	remote := replaceEnv(base, "NODRAIL_STATE_DIR", filepath.Join(t.TempDir(), "other"))
	remote = append(remote, "TRACEPARENT="+child["traceparent"].(string))
	next := call(remote, "", "", "stage", "start", "verify", "--run", "remote", "--attempt", "check")
	if next["traceparent"] == child["traceparent"] {
		t.Fatal("remote returned incoming context")
	}
	call(remote, "", "", "stage", "end", "verify", "--run", "remote", "--attempt", "check")
	call(env, "", "", "stage", "end", "handoff")
	waitForDrain(t, bin, cfg, remote)
	waitForDrain(t, bin, cfg, base)
	status := call(base, "", "", "status", "--export")
	counts := status["counters"].(map[string]any)
	if counts["stages_started"] != float64(2) || counts["stages_completed"] != float64(2) || counts["attempts_with_receipt"] != float64(1) {
		t.Fatalf("coverage: %v", counts)
	}
	waitForDrain(t, bin, cfg, base)
	call(base, "", "", "status")
	if bytes.Contains(r.allBytes(), []byte("CANARY")) {
		t.Fatal("rejected receipt leaked")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	var health int
	for _, req := range r.logs {
		for _, res := range req.ResourceLogs {
			for _, scope := range res.ScopeLogs {
				for _, l := range scope.LogRecords {
					if l.EventName == "nodrail.health" {
						health++
						c := protoAttr(l.Body.GetKvlistValue().GetValues(), "counters").GetKvlistValue().GetValues()
						if protoAttr(c, "attempts_with_receipt").GetIntValue() != 1 || protoAttr(c, "stages_completed").GetIntValue() != 2 || len(l.TraceId) != 0 {
							t.Fatal("invalid health snapshot")
						}
					}
				}
			}
		}
	}
	if health != 1 {
		t.Fatalf("expected one explicit snapshot, got %d", health)
	}
	spans := map[string]*trace.Span{}
	for _, req := range r.traces {
		for _, res := range req.ResourceSpans {
			for _, scope := range res.ScopeSpans {
				for _, s := range scope.Spans {
					spans[protoAttr(s.Attributes, "nodrail.stage").GetStringValue()] = s
				}
			}
		}
	}
	a, b, c := spans["handoff"], spans["review"], spans["verify"]
	if a == nil || b == nil || c == nil || !bytes.Equal(a.TraceId, c.TraceId) || !bytes.Equal(b.ParentSpanId, a.SpanId) || !bytes.Equal(c.ParentSpanId, b.SpanId) || next["traceparent"] != fmt.Sprintf("00-%x-%x-01", c.TraceId, c.SpanId) {
		t.Fatal("broken propagated trace")
	}
}
