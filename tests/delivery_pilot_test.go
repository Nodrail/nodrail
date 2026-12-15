package tests

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// Lose the sender between a receiver accepting bytes and returning its
// acknowledgement. Redelivery is expected and must preserve event identity.
func TestDeliveryInterruptedSender(t *testing.T) {
	bin, cfg := buildScriptCLI(t), writeFixtureConfig(t, "nodrail.yaml")
	var online atomic.Bool
	bodies := make(chan []byte, 3)
	release := make(chan struct{})
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if !online.Load() {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(503)
			return
		}
		b, err := io.ReadAll(req.Body)
		if err != nil {
			t.Error(err)
			return
		}
		count := n.Add(1)
		if count <= 3 {
			bodies <- b
		}
		if count == 1 {
			select {
			case <-release:
			case <-req.Context().Done():
			}
		}
		w.WriteHeader(200)
	}))
	defer srv.Close()
	defer close(release)
	env := []string{"NODRAIL_CONFIG=" + cfg, "NODRAIL_STATE_DIR=" + filepath.Join(t.TempDir(), "state"), "NODRAIL_OTLP_ENDPOINT=" + srv.URL}
	line := `{"id":"s","op":"start","at":"2026-01-01T00:00:00Z","run":"demo","attempt":"one","actor":"dev"}` + "\n"
	a := runRecord(t, bin, cfg, env, line)
	if len(a) != 1 || a[0]["status"] != "accepted" {
		t.Fatal(a)
	}
	waitDue := func() {
		t.Helper()
		deadline := time.Now().Add(13 * time.Second)
		for {
			s := operationStatus(t, bin, cfg, env)
			if s["pending"] == float64(1) && s["retrying"] == float64(1) && s["deferred"] == float64(0) && s["draining"] == false {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("request did not become available: %v", s)
			}
			time.Sleep(150 * time.Millisecond)
		}
	}
	waitDue()
	online.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "flush", "--config", cfg)
	cmd.Env = env
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var first []byte
	select {
	case first = <-bodies:
	case <-ctx.Done():
		_ = cmd.Wait()
		t.Fatal("sender never reached the receiver")
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Error(err)
	}
	if cmd.Wait() == nil {
		t.Fatal("sender unexpectedly finished")
	}
	waitDue()
	runFlush(t, bin, cfg, env)
	if n.Load() != 2 || len(first) == 0 || !bytes.Equal(first, <-bodies) {
		t.Fatal("expected exactly two identical deliveries")
	}
	s := operationStatus(t, bin, cfg, env)
	if s["pending"] != float64(0) || s["counters"].(map[string]any)["recovered_claim"] != float64(1) {
		t.Fatalf("failed recovery: %v", s)
	}
	t.Log("receiver saw the identical log twice after a lost acknowledgement")
}

// This uses only made-up messages. No tenant hooks, repositories or data.
func TestDeliveryNativeReceiptFormats(t *testing.T) {
	bin := buildScriptCLI(t)
	cfg := writeFixtureConfig(t, "nodrail.yaml")
	b, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatal(err)
	}
	b = bytes.ReplaceAll(b, []byte("maker: report"), []byte("dev: report"))
	if err = os.WriteFile(cfg, b, 0600); err != nil {
		t.Fatal(err)
	}
	for _, host := range []string{"claude-code", "codex"} {
		t.Run(host, func(t *testing.T) {
			r := new(scriptReceiver)
			srv := httptest.NewServer(r)
			defer srv.Close()
			root := t.TempDir()
			state := filepath.Join(t.TempDir(), "state")
			env := []string{"NODRAIL_CONFIG=" + cfg, "NODRAIL_ROOT=" + root, "NODRAIL_STATE_DIR=" + state, "NODRAIL_OTLP_ENDPOINT=" + srv.URL}
			native := "```nodrail-receipt\n{\"decision\":\"ready\",\"issues\":0,\"note\":\"SECRET_PILOT_TOKEN\"}\n```"
			legacy := "RECEIPT dev\ndecision: ready\nissues: 0\nnote: SECRET_PILOT_TOKEN"
			for i, body := range []string{legacy, native, native + "\nmore prose", native + "\n" + native} {
				for _, event := range []string{"SessionStart", "SubagentStart", "SubagentStop", "SessionEnd"} {
					v := map[string]string{"hook_event_name": event, "session_id": fmt.Sprint(i), "cwd": root, "turn_id": "test"}
					if event == "SubagentStart" || event == "SubagentStop" {
						v["agent_id"] = "child"
						v["agent_type"] = "dev"
					}
					if event == "SubagentStop" {
						v["last_assistant_message"] = body
					}
					raw, _ := json.Marshal(v)
					runHookProcess(t, bin, host, env, string(raw))
				}
				waitForPackagedDrain(t, state, bin, cfg, env)
				want := float64(1)
				if i == 0 {
					want = 0
				}
				if got := r.metricSummary()["sample.claims"].Sum; got != want {
					t.Fatalf("case %d got %v cumulative claims, want %v", i, got, want)
				}
			}
			if bytes.Contains(r.allBytes(), []byte("SECRET_PILOT_TOKEN")) {
				t.Fatal("unshared field escaped")
			}
			t.Log("only the single terminal JSON receipt was counted")
		})
	}
}

// Kill just the disposable writer after a durable acknowledgement while
// its input is still open. A replacement writer replays the original IDs.
func TestDeliveryInterruptedProducer(t *testing.T) {
	bin := buildScriptCLI(t)
	cfg, err := filepath.Abs("../examples/delivery/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	r := new(scriptReceiver)
	srv := httptest.NewServer(r)
	defer srv.Close()
	env := []string{"NODRAIL_CONFIG=" + cfg, "NODRAIL_STATE_DIR=" + filepath.Join(t.TempDir(), "state"), "NODRAIL_OTLP_ENDPOINT=" + srv.URL}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "record")
	cmd.Env = env
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		in.Close()
		if cmd.ProcessState == nil {
			cancel()
			_ = cmd.Wait()
		}
	}()
	start := `{"id":"s","op":"start","at":"2026-01-01T00:00:00Z","run":"demo","attempt":"one","actor":"dev","stage":"build"}` + "\n"
	claim := `{"id":"r","op":"record","at":"2026-01-01T00:00:01Z","run":"demo","attempt":"one","source":"handback","data":{"result":"DONE","revision":"rev1"}}` + "\n"
	end := `{"id":"e","op":"end","at":"2026-01-01T00:00:02Z","run":"demo","attempt":"one"}` + "\n"
	if _, err = fmt.Fprint(in, start+claim); err != nil {
		t.Fatal(err)
	}
	scan := bufio.NewScanner(out)
	for range 2 {
		var ack map[string]any
		if !scan.Scan() || json.Unmarshal(scan.Bytes(), &ack) != nil || ack["status"] != "accepted" {
			t.Fatal("missing durable admission")
		}
	}
	if err = cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if cmd.Wait() == nil {
		t.Fatal("producer unexpectedly finished")
	}
	waitForDrain(t, bin, cfg, env)
	if logs, spans, _ := r.counts(); logs != 2 || spans != 0 {
		t.Fatalf("before restart: logs=%d spans=%d", logs, spans)
	}
	if operationStatus(t, bin, cfg, env)["active_intervals"] != float64(1) {
		t.Fatal("a claim closed a stage")
	}
	a := runRecord(t, bin, cfg, env, start+claim+end)
	if len(a) != 3 || a[0]["status"] != "duplicate" || a[1]["status"] != "duplicate" || a[2]["status"] != "accepted" {
		t.Fatalf("restart: %v", a)
	}
	waitForDrain(t, bin, cfg, env)
	if logs, spans, _ := r.counts(); logs != 3 || spans != 1 {
		t.Fatalf("after restart: logs=%d spans=%d", logs, spans)
	}
}
