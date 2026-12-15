package tests

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A persistent JSONL input stream can outlive an edit to nodrail.yaml.
// An old producer must never retire a newer producer's queued observations.
func TestOldStreamCannotReplaceNewGeneration(t *testing.T) {
	bin, cfg := buildScriptCLI(t), writeFixtureConfig(t, "nodrail.yaml")
	received := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		select {
		case received <- struct{}{}:
		default:
		}
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(503)
	}))
	defer srv.Close()
	env := scriptTestEnv(t, srv.URL, filepath.Join(t.TempDir(), "state"), "")
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "record", "--config", cfg)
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
	defer func() { in.Close(); _ = cmd.Wait() }()
	scan := bufio.NewScanner(out)
	line := func(id string) string {
		return fmt.Sprintf(`{"op":"start","at":"2026-01-01T00:00:00Z","id":"%s","run":"%s","attempt":"one","actor":"probe"}`+"\n", id, id)
	}
	feed := func(id string) map[string]any {
		t.Helper()
		if _, err := fmt.Fprint(in, line(id)); err != nil {
			t.Fatal(err)
		}
		var ack map[string]any
		if !scan.Scan() || json.Unmarshal(scan.Bytes(), &ack) != nil {
			t.Fatalf("missing ack: %s %v", scan.Text(), scan.Err())
		}
		return ack
	}
	if a := feed("old"); a["status"] != "accepted" {
		t.Fatal(a)
	}
	select {
	case <-received:
	case <-time.After(2 * time.Second):
		t.Error("record acknowledged input but did not wake delivery while stdin remained open")
	}
	raw, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatal(err)
	}
	raw = bytes.Replace(raw, []byte("names: true"), []byte("names: false"), 1)
	if err = os.WriteFile(cfg, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if a := feed("after-edit"); a["status"] != "rejected" || a["code"] != "generation_changed" {
		t.Errorf("stream still accepts the old projection before the next process starts: %v", a)
	}
	if a := runRecord(t, bin, cfg, env, line("new")); len(a) != 1 || a[0]["status"] != "accepted" {
		t.Fatal(a)
	}
	before := operationStatus(t, bin, cfg, env)
	late := feed("late")
	after := operationStatus(t, bin, cfg, env)
	t.Logf("late=%v, pending %v -> %v, stale %v -> %v", late["status"], before["pending"], after["pending"], before["counters"].(map[string]any)["stale"], after["counters"].(map[string]any)["stale"])
	if late["code"] != "generation_changed" || late["status"] != "rejected" || after["pending"] != float64(1) || after["counters"].(map[string]any)["stale"] != float64(1) {
		t.Error("an old stream replaced live state")
	}
	if a := runRecord(t, bin, cfg, env, line("new")); len(a) != 1 || a[0]["status"] != "duplicate" {
		t.Errorf("new record lost its deduplication history: %v", a)
	}
}

func TestRetryWithOnlyMetricsOffline(t *testing.T) {
	bin, cfg := buildScriptCLI(t), writeFixtureConfig(t, "nodrail.yaml")
	raw, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfg, append(raw, []byte("\nlimits:\n  active_items: 1\n")...), 0600); err != nil {
		t.Fatal(err)
	}
	var online atomic.Bool
	r := new(scriptReceiver)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/v1/metrics" && !online.Load() {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(503)
			return
		}
		r.ServeHTTP(w, req)
	}))
	defer server.Close()
	env := scriptTestEnv(t, server.URL, filepath.Join(t.TempDir(), "state"), "")
	record := func(i int) string {
		return fmt.Sprintf(`{"op":"record","at":"2026-01-01T00:00:01Z","id":"claim-%d","run":"work","attempt":"one","source":"report","data":{"decision":"ready","issues":%d}}`+"\n", i, i)
	}
	var lines strings.Builder
	lines.WriteString(`{"op":"start","at":"2026-01-01T00:00:00Z","id":"begin","run":"work","attempt":"one","actor":"probe"}` + "\n")
	for i := 1; i <= 6; i++ {
		lines.WriteString(record(i))
	}
	acks := runRecord(t, bin, cfg, env, lines.String())
	if len(acks) != 7 {
		t.Fatalf("missing acks: %v", acks)
	}
	for _, ack := range acks {
		if ack["status"] != "accepted" {
			t.Fatal(ack)
		}
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		st := operationStatus(t, bin, cfg, env)
		l, _, m := r.counts()
		if st["pending"] == float64(6) && st["draining"] == false && l == 7 && m == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("partial outage setup: %v", st)
		}
		time.Sleep(25 * time.Millisecond)
	}
	again := runRecord(t, bin, cfg, env, record(1))
	if len(again) != 1 || again[0]["status"] != "duplicate" || again[0]["event"] != acks[1]["event"] {
		t.Fatalf("restart replay: %v", again)
	}
	online.Store(true)
	deadline = time.Now().Add(6 * time.Second)
	for {
		cmd := exec.Command(bin, "flush", "--config", cfg)
		cmd.Env = env
		if err := cmd.Run(); err == nil {
			break
		} else if exitStatus(err) != 3 || time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(75 * time.Millisecond)
	}
	totals := r.metricSummary()
	l, _, _ := r.counts()
	t.Logf("logs=%d claims=%v issues=%v", l, totals["sample.claims"].Sum, totals["sample.issues"].Sum)
	if l != 7 || totals["sample.claims"].Sum != 6 || totals["sample.issues"].Sum != 21 {
		t.Fatal("replay changed observations")
	}
}
