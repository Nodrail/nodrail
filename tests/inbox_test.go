package tests

import (
	"bytes"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Kill a real flush process while the snapshot is inaccessible. Preserve
// the encrypted inputs and then reproduce the post-commit/pre-unlink disk
// image too. Even the ID-less Claude lifecycle events must appear once.
func TestHookInboxCrashBoundaries(t *testing.T) {
	bin, cfg := buildScriptCLI(t), writeFixtureConfig(t, "nodrail.yaml")
	receiver := new(scriptReceiver)
	server := httptest.NewServer(receiver)
	defer server.Close()
	root := t.TempDir()
	base := filepath.Join(t.TempDir(), "state")
	env := operationEnv(t, cfg, root, base, server.URL)
	_ = operationStatus(t, bin, cfg, env)
	paths, _ := filepath.Glob(filepath.Join(base, "*", "lock"))
	if len(paths) != 1 {
		t.Fatal(paths)
	}
	dir := filepath.Dir(paths[0])
	hold := func(name string) *os.File {
		f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { f.Close() })
		if err = unix.Flock(int(f.Fd()), unix.LOCK_EX); err != nil {
			t.Fatal(err)
		}
		return f
	}
	// No auto-consumer. This is equivalent to losing the elected process.
	election := hold("inbox.drain")
	state := hold("lock")
	legacy := hold("group.lock")
	lines := strings.Split(strings.TrimSpace(string(readLifeFixture(t, "claude-code.jsonl"))), "\n")
	for _, line := range lines {
		payload := strings.ReplaceAll(strings.ReplaceAll(line, "/demo", root), "\"s1\"", "\"CANARY_SESSION\"")
		runHookProcess(t, bin, "claude-code", env, payload)
	}
	names, _ := filepath.Glob(filepath.Join(dir, "hook-v1-*"))
	if len(names) != len(lines) {
		t.Fatalf("durable records %d, want %d", len(names), len(lines))
	}
	snapshot := map[string][]byte{}
	for _, name := range names {
		data, err := os.ReadFile(name)
		info, statErr := os.Stat(name)
		if err != nil || statErr != nil || info.Mode().Perm() != 0600 || bytes.Contains(data, []byte("CANARY")) {
			t.Fatal("unsafe or missing inbox record")
		}
		snapshot[name] = data
	}
	election.Close()
	legacy.Close()
	cmd := exec.Command(bin, "flush", "--config", cfg)
	cmd.Env = env
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(120 * time.Millisecond)
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil {
		t.Fatal("expected process kill")
	}
	state.Close()
	st := operationStatus(t, bin, cfg, env)
	if st["inbox_pending"] != float64(len(lines)) || st["pending"] != float64(0) {
		t.Fatalf("lost before restart: %v", st)
	}
	runFlush(t, bin, cfg, env)
	for name, data := range snapshot {
		if _, err := os.Stat(name); !os.IsNotExist(err) {
			t.Fatal("committed file not retired")
		}
		if err := os.WriteFile(name, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	runFlush(t, bin, cfg, env)
	runFlush(t, bin, cfg, env)
	st = operationStatus(t, bin, cfg, env)
	c := st["counters"].(map[string]any)
	logs, spans, _ := receiver.counts()
	if c["accepted"] != float64(7) || c["dropped"] != float64(0) || c["inbox_processed"] != float64(7) || st["inbox_pending"] != float64(0) || st["pending"] != float64(0) || logs != 8 || spans != 3 || receiver.metricSummary()["sample.claims"].Sum != 1 {
		t.Fatalf("lost or duplicated: logs=%d spans=%d status=%v", logs, spans, st)
	}
	receiver.mu.Lock()
	defer receiver.mu.Unlock()
	ids := map[string]bool{}
	for _, q := range receiver.logs {
		for _, res := range q.ResourceLogs {
			for _, scope := range res.ScopeLogs {
				for _, l := range scope.LogRecords {
					id := protoAttr(l.Attributes, "nodrail.event.id").GetStringValue()
					if id == "" || ids[id] {
						t.Fatalf("missing or duplicate event ID %q", id)
					}
					ids[id] = true
				}
			}
		}
	}
}
