package tests

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Reuse every host ID across adapters, and every child/tool ID across
// sessions. Each phase finishes before its corresponding end can begin.
func TestComplexityMixedOutage(t *testing.T) {
	complexityOptIn(t)
	bin, cfg := buildScriptCLI(t), writeFixtureConfig(t, "nodrail.yaml")
	file, err := os.OpenFile(cfg, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = file.WriteString("\nstages:\n  build:\n    start: {agent: maker}\n  check:\n    start: {tool: Bash}\n")
	if err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	var online atomic.Bool
	var unavailable atomic.Int64
	r := new(scriptReceiver)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		if !online.Load() {
			unavailable.Add(1)
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(503)
			return
		}
		time.Sleep(2 * time.Millisecond)
		r.ServeHTTP(w, q)
	}))
	defer srv.Close()
	root := t.TempDir()
	env := operationEnv(t, cfg, root, filepath.Join(t.TempDir(), "state"), srv.URL)
	n := 64
	switch os.Getenv("NODRAIL_PRESSURE") {
	case "128":
		n = 128
	case "256":
		n = 256
	}
	hosts := []string{"codex", "claude-code"}
	var fixtures [][]string
	for _, h := range hosts {
		fixtures = append(fixtures, strings.Split(strings.TrimSpace(string(readLifeFixture(t, h+".jsonl"))), "\n"))
	}
	var durations []time.Duration
	for phase := 0; phase < 7; phase++ {
		var wg sync.WaitGroup
		times := make([]time.Duration, n)
		start := make(chan struct{})
		for i := range n {
			var event map[string]any
			if err := json.Unmarshal([]byte(fixtures[i%2][phase]), &event); err != nil {
				t.Fatal(err)
			}
			event["cwd"], event["session_id"] = root, fmt.Sprintf("s-%d", i/2)
			raw, _ := json.Marshal(event)
			wg.Add(1)
			go func() {
				defer wg.Done()
				cmd := exec.Command(bin, "hook", hosts[i%2])
				cmd.Env = replaceEnv(env, "SAMPLE_WORK", fmt.Sprintf("w-%d", i))
				cmd.Stdin = bytes.NewReader(raw)
				<-start
				then := time.Now()
				out, err := cmd.CombinedOutput()
				times[i] = time.Since(then)
				if err != nil || string(out) != "{}\n" {
					t.Errorf("hook %d: %v %q", i, err, out)
				}
			}()
		}
		close(start)
		wg.Wait()
		durations = append(durations, times...)
	}
	sort.Slice(durations, func(i, j int) bool { return durations[i] < durations[j] })
	st := waitInbox(t, bin, cfg, env)
	t.Logf("outage: failures=%d hook p95=%s max=%s status=%v", unavailable.Load(), durations[(95*len(durations)-1)/100], durations[len(durations)-1], st)
	if unavailable.Load() == 0 || st["pending"] != float64(n*11) || st["active_intervals"] != float64(0) || st["hook_lock_timeout_seen"] == true || st["inbox_write_failed"] == true || st["inbox_held"] != float64(0) {
		t.Error("unexpected outage accounting")
	}
	online.Store(true)
	began := time.Now()
	for time.Since(began) < 25*time.Second {
		cmd := exec.Command(bin, "flush", "--config", cfg)
		cmd.Env = env
		if err := cmd.Run(); err != nil && exitStatus(err) != 3 {
			t.Fatal(err)
		}
		st = operationStatus(t, bin, cfg, env)
		if st["pending"] == float64(0) && st["draining"] != true {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	l, s, _ := r.counts()
	totals := r.metricSummary()
	t.Logf("recovery: logs=%d spans=%d claims=%v elapsed=%s status=%v", l, s, totals["sample.claims"].Sum, time.Since(began), st)
	if l != 8*n || s != 3*n || totals["sample.claims"].Sum != float64(n) || totals["sample.elapsed"].Count != uint64(n) || st["pending"] != float64(0) {
		t.Error("lost or duplicated signals")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	traces := map[string]string{}
	refs := map[string]string{}
	counts := map[string]int{}
	ids := map[string]bool{}
	for _, q := range r.logs {
		for _, res := range q.ResourceLogs {
			for _, scope := range res.ScopeLogs {
				for _, log := range scope.LogRecords {
					attr := func(k string) string { return protoAttr(log.Attributes, "nodrail."+k).GetStringValue() }
					work, id, trace := attr("key.work"), attr("event.id"), string(log.TraceId)
					if id == "" || ids[id] || trace == "" || (traces[trace] != "" && traces[trace] != work) {
						t.Fatal("identity or trace collision")
					}
					traces[trace] = work
					ids[id] = true
					counts[work]++
					want := ""
					switch log.EventName {
					case "nodrail.attempt.start", "nodrail.attempt.end", "nodrail.record":
						want = "build"
					case "nodrail.tool.start", "nodrail.tool.end":
						want = "check"
					}
					if attr("stage") != want {
						t.Fatalf("wrong stage %q on %s", attr("stage"), log.EventName)
					}
					if want != "" {
						k := work + "/" + want
						ref := attr("stage.ref")
						if ref == "" || refs[k] != "" && refs[k] != ref {
							t.Fatal("stage changed mid-attempt")
						}
						refs[k] = ref
					}
				}
			}
		}
	}
	if len(traces) != n || len(refs) != 2*n {
		t.Fatalf("traces=%d stages=%d", len(traces), len(refs))
	}
	for i := range n {
		if counts[fmt.Sprintf("w-%d", i)] != 8 {
			t.Fatalf("work %d lost events", i)
		}
	}
}
