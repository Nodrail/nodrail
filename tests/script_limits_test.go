package tests

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	"google.golang.org/protobuf/proto"
)

func TestRecordOversizeNullAndFinalUnterminatedLine(t *testing.T) {
	bin := buildLifeCLI(t)
	sink := new(scriptReceiver)
	server := httptest.NewServer(sink)
	defer server.Close()
	config := writeFixtureConfig(t, "nodrail.yaml")
	env := scriptTestEnv(t, server.URL, filepath.Join(t.TempDir(), "state"), "")
	const prefix = `{"at":"2026-01-01T00:00:00Z","run":"limits","attempt":"one","op":"record","source":"report",`
	lines := []string{
		prefix + `"id":"reused","data":{"decision":"ready","issues":0}}`,
		"{malformed",
		strings.Repeat("x", 65537),
		prefix + `"id":"null","data":{"decision":"ready","issues":null}}`,
		prefix + `"id":"fraction","data":{"decision":"ready","issues":0.5}}`,
		prefix + `"id":"reused","data":{"decision":"ready","issues":1}}`,
		prefix + `"id":"zero","data":{"decision":"ready","issues":0}}`,
	}
	cmd := exec.Command(bin, "record", "--config", config)
	cmd.Env, cmd.Stdin = env, strings.NewReader(strings.Join(lines, "\n"))
	out, err := cmd.Output()
	if exitStatus(err) != 2 {
		t.Fatalf("expected validation failure exit, got %v", err)
	}
	acks := bytes.Split(bytes.TrimSpace(out), []byte("\n"))
	if len(acks) != len(lines) {
		t.Fatalf("expected %d acknowledgements, got %d", len(lines), len(acks))
	}
	for i, raw := range acks {
		var ack struct {
			Line         int
			Status, Code string
		}
		if err := json.Unmarshal(raw, &ack); err != nil {
			t.Fatal(err)
		}
		if ack.Line != i+1 {
			t.Fatalf("ack line = %d, want %d", ack.Line, i+1)
		}
		if i > 0 && i < len(acks)-1 && (ack.Status != "rejected" || ack.Code == "") {
			t.Fatalf("unexpected reject: %+v", ack)
		}
		if i == 2 && ack.Code != "line_too_large" {
			t.Fatalf("oversize diagnostic: %s", ack.Code)
		}
		if i == 5 && ack.Code != "duplicate_id_conflict" {
			t.Fatalf("duplicate conflict diagnostic: %s", ack.Code)
		}
		if (i == 0 || i == len(acks)-1) && ack.Status != "accepted" {
			t.Fatalf("zero with missing optional field did not pass: %+v", ack)
		}
	}
	waitDelivered(t, bin, config, env, 1)
}

func TestPendingProjectedBytesExcludePrivateNativeData(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) }))
	defer server.Close()
	bin := buildLifeCLI(t)
	root := t.TempDir()
	state := filepath.Join(t.TempDir(), "state")
	config := writeFixtureConfig(t, "nodrail.yaml")
	env := operationEnv(t, config, root, state, server.URL)
	input, _ := json.Marshal(map[string]string{"hook_event_name": "SessionStart", "cwd": root,
		"session_id": "CANARY_RAW_SESSION", "transcript_path": "CANARY_RAW_PATH", "prompt": "CANARY_PROMPT", "model": "offline-fixture"})
	runHookProcess(t, bin, "codex", env, string(input))
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		local := operationStatus(t, bin, config, env)
		if local["pending"] == float64(1) && local["draining"] == false {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	files, err := filepath.Glob(filepath.Join(state, "*", "state.json"))
	if err != nil || len(files) != 1 {
		t.Fatalf("expected one private state file, got %d: %v", len(files), err)
	}
	snapshot, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(snapshot, []byte("CANARY")) || bytes.Contains(snapshot, []byte(root)) {
		t.Fatal("private plaintext in state")
	}
	var projected struct {
		Queue []struct {
			Signal  string
			Payload []byte
		}
	}
	if err := json.Unmarshal(snapshot, &projected); err != nil || len(projected.Queue) != 1 || projected.Queue[0].Signal != "logs" {
		t.Fatalf("expected one queued log: %v", err)
	}
	payload := projected.Queue[0].Payload
	if bytes.Contains(payload, []byte("CANARY")) || bytes.Contains(payload, []byte(root)) {
		t.Fatal("private input in encoded OTLP")
	}
	req := new(collectlogs.ExportLogsServiceRequest)
	if err := proto.Unmarshal(payload, req); err != nil {
		t.Fatal(err)
	}
	l := req.ResourceLogs[0].ScopeLogs[0].LogRecords[0]
	if l.EventName != "nodrail.session.start" || len(l.TraceId) != 16 || l.GetBody() != nil {
		t.Fatal("wrong projected lifecycle log")
	}
}
