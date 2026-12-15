package tests

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	tracedata "go.opentelemetry.io/proto/otlp/trace/v1"
)

func complexityOptIn(t *testing.T) {
	t.Helper()
	if os.Getenv("NODRAIL_COMPLEXITY") != "1" {
		t.Skip("set NODRAIL_COMPLEXITY=1 to run bounded process stress")
	}
}

func TestComplexityDeepScriptParentChain(t *testing.T) {
	complexityOptIn(t)
	r := new(scriptReceiver)
	srv := httptest.NewServer(r)
	defer srv.Close()
	bin, config := buildScriptCLI(t), writeFixtureConfig(t, "nodrail.yaml")
	env := scriptTestEnv(t, srv.URL, filepath.Join(t.TempDir(), "state"), "")
	var input strings.Builder
	const depth = 36
	for i := 0; i < depth; i++ {
		parent := ""
		if i > 0 {
			parent = fmt.Sprintf(`,"parent":%q`, fmt.Sprintf("a%d", i-1))
		}
		fmt.Fprintf(&input, `{"id":"s%d","at":"2026-01-01T00:00:%02dZ","run":"deep","attempt":"a%d","op":"start","actor":"worker"%s}`+"\n", i, i, i, parent)
	}
	for i := depth - 1; i >= 0; i-- {
		fmt.Fprintf(&input, `{"id":"e%d","at":"2026-01-01T00:01:%02dZ","run":"deep","attempt":"a%d","op":"end"}`+"\n", i, depth-1-i, i)
	}
	acks := runRecord(t, bin, config, env, input.String())
	if len(acks) != depth*2 {
		t.Fatalf("acks=%d want %d", len(acks), depth*2)
	}
	for i, a := range acks {
		if a["status"] != "accepted" {
			t.Fatalf("event %d: %v", i, a)
		}
	}
	waitForDrain(t, bin, config, env)
	elapsed := r.metricSummary()["sample.elapsed"]
	if elapsed.Count != depth {
		t.Fatalf("elapsed points=%d", elapsed.Count)
	}
	logs, spans, metrics := r.counts()
	if logs != depth*2 || spans != depth || metrics != 1 {
		t.Fatalf("received logs/spans/metrics=%d/%d/%d", logs, spans, metrics)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	byAttempt := map[string]*tracedata.Span{}
	for _, req := range r.traces {
		for _, resource := range req.ResourceSpans {
			for _, scope := range resource.ScopeSpans {
				for _, span := range scope.Spans {
					if a := protoAttr(span.Attributes, "nodrail.attempt"); a != nil {
						byAttempt[a.GetStringValue()] = span
					}
				}
			}
		}
	}
	if len(byAttempt) != depth {
		t.Fatalf("decoded spans=%d want %d", len(byAttempt), depth)
	}
	var trace []byte
	for i := 0; i < depth; i++ {
		span := byAttempt[acks[i]["attempt"].(string)]
		if span == nil || len(span.TraceId) != 16 || len(span.SpanId) != 8 {
			t.Fatalf("invalid span a%d: %#v", i, span)
		}
		if i == 0 {
			if len(span.ParentSpanId) != 0 {
				t.Fatal("root has parent")
			}
			trace = span.TraceId
		} else if !bytes.Equal(span.ParentSpanId, byAttempt[acks[i-1]["attempt"].(string)].SpanId) || !bytes.Equal(span.TraceId, trace) {
			t.Fatalf("parent/trace mismatch at a%d", i)
		}
	}
	t.Logf("depth=%d logs=%d spans=%d elapsed=%d", depth, logs, spans, elapsed.Count)
}

func TestComplexityConcurrentHookBursts(t *testing.T) {
	complexityOptIn(t)
	bin, config := buildScriptCLI(t), writeFixtureConfig(t, "nodrail.yaml")
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "shared")
	sizes := []int{1, 8, 16, 32}
	if profile := os.Getenv("NODRAIL_BURSTS"); profile != "" {
		sizes = nil
		for _, raw := range strings.Split(profile, ",") {
			n, err := strconv.Atoi(raw)
			if err != nil || n < 1 || n > 256 {
				t.Fatal("expected burst sizes in [1,256]")
			}
			sizes = append(sizes, n)
		}
	}
	for _, host := range []string{"codex", "claude-code"} {
		for _, n := range sizes {
			t.Run(fmt.Sprintf("%s/%d", host, n), func(t *testing.T) {
				r := new(scriptReceiver)
				srv := httptest.NewServer(r)
				defer srv.Close()
				env := operationEnv(t, config, root, filepath.Join(state, host, fmt.Sprint(n)), srv.URL)
				if os.Getenv("NODRAIL_WARM_STATE") == "1" {
					acks := runRecord(t, bin, config, env, complexityStarts(200))
					if len(acks) != 200 {
						t.Fatal("warm-up admission")
					}
					waitForDrain(t, bin, config, env)
					if l, _, _ := r.counts(); l != 200 {
						t.Fatalf("warm-up received %d", l)
					}
					r.mu.Lock()
					r.logs = nil
					r.mu.Unlock()
				}
				base := 0.0
				if os.Getenv("NODRAIL_WARM_STATE") == "1" {
					base = 200
				}
				var event map[string]any
				first, _, _ := bytes.Cut(readLifeFixture(t, host+".jsonl"), []byte("\n"))
				if err := json.Unmarshal(first, &event); err != nil || event["hook_event_name"] != "SessionStart" {
					t.Fatalf("fixture: %v", err)
				}
				event["cwd"] = root
				start := make(chan struct{})
				var wg sync.WaitGroup
				errs := make(chan error, n)
				latencies := make([]time.Duration, n)
				for i := 0; i < n; i++ {
					event["session_id"] = fmt.Sprintf("burst-%d", i)
					raw, err := json.Marshal(event)
					if err != nil {
						t.Fatal(err)
					}
					wg.Add(1)
					go func() {
						defer wg.Done()
						<-start
						began := time.Now()
						cmd := exec.Command(bin, "hook", host)
						cmd.Env, cmd.Stdin = replaceEnv(env, "SAMPLE_WORK", fmt.Sprintf("work-%d", i)), bytes.NewReader(raw)
						out, err := cmd.CombinedOutput()
						latencies[i] = time.Since(began)
						if err == nil && string(out) != "{}\n" {
							err = fmt.Errorf("hook response %q", out)
						}
						errs <- err
					}()
				}
				burst := time.Now()
				close(start)
				wg.Wait()
				hooksDone := time.Since(burst)
				close(errs)
				failures := 0
				for err := range errs {
					if err != nil {
						failures++
						if failures == 1 {
							t.Errorf("hook process: %v", err)
						}
					}
				}
				// Keep partial results visible even if automatic delivery stalls.
				status := operationStatus(t, bin, config, env)
				initial := status["pending"]
				deadline := time.Now().Add(8 * time.Second)
				for (status["pending"] != float64(0) || status["inbox_pending"] != float64(0) || status["draining"] == true) && time.Now().Before(deadline) {
					time.Sleep(20 * time.Millisecond)
					status = operationStatus(t, bin, config, env)
				}
				total := time.Since(burst)
				sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
				l, _, _ := r.counts()
				counters, _ := status["counters"].(map[string]any)
				timeout := status["hook_lock_timeout_seen"] == true
				accepted, _ := counters["accepted"].(float64)
				accepted -= base
				t.Logf("%s n=%d errors=%d accepted=%v received=%d timeout=%t pending=%v->%v p95=%dms hooks=%dms total=%dms", host, n, failures, accepted, l, timeout, initial, status["pending"], latencies[(95*n-1)/100].Milliseconds(), hooksDone.Milliseconds(), total.Milliseconds())
				if status["pending"] != float64(0) && os.Getenv("NODRAIL_RECOVERY") == "1" {
					runFlush(t, bin, config, env)
					r.mu.Lock()
					ids := map[string]bool{}
					totalLogs := 0
					for _, req := range r.logs {
						for _, resource := range req.ResourceLogs {
							for _, scope := range resource.ScopeLogs {
								for _, rec := range scope.LogRecords {
									id := protoAttr(rec.Attributes, "nodrail.event.id").GetStringValue()
									if id != "" {
										ids[id] = true
									}
									totalLogs++
								}
							}
						}
					}
					r.mu.Unlock()
					t.Logf("%s recovered logs=%d distinct=%d accepted=%.0f", host, totalLogs, len(ids), accepted)
					if float64(len(ids)) != accepted {
						t.Error("incomplete recovery")
					}
				}
				// Group commits must retain every producer's own exported context.
				r.mu.Lock()
				work := map[string]bool{}
				for _, req := range r.logs {
					for _, resource := range req.ResourceLogs {
						for _, scope := range resource.ScopeLogs {
							for _, rec := range scope.LogRecords {
								work[protoAttr(rec.Attributes, "nodrail.key.work").GetStringValue()] = true
							}
						}
					}
				}
				r.mu.Unlock()
				for i := range n {
					if !work[fmt.Sprintf("work-%d", i)] {
						t.Errorf("missing work key %d (%d distinct)", i, len(work))
						break
					}
				}
				if timeout || l != n || accepted != float64(n) || status["pending"] != float64(0) || status["draining"] == true {
					t.Fatalf("received %d records from %d attempts", l, n)
				}
			})
		}
	}
}

// A single producer stops after handing off more requests than a worker's
// iteration budget. Measure unattended delivery before testing recovery.
func TestComplexityIdleBacklog(t *testing.T) {
	complexityOptIn(t)
	if os.Getenv("NODRAIL_BACKLOG") != "1" {
		t.Skip("set NODRAIL_BACKLOG=1")
	}
	r := new(scriptReceiver)
	srv := httptest.NewServer(r)
	defer srv.Close()
	bin, config := buildScriptCLI(t), writeFixtureConfig(t, "nodrail.yaml")
	env := scriptTestEnv(t, srv.URL, filepath.Join(t.TempDir(), "state"), "")
	const n = 257
	start := time.Now()
	acks := runRecord(t, bin, config, env, complexityStarts(n))
	if len(acks) != n {
		t.Fatal(len(acks))
	}
	for i, a := range acks {
		if a["status"] != "accepted" {
			t.Fatalf("event %d: %v", i, a)
		}
	}
	admit := time.Since(start)
	status := operationStatus(t, bin, config, env)
	end := time.Now().Add(16 * time.Second)
	for status["draining"] == true && time.Now().Before(end) {
		time.Sleep(100 * time.Millisecond)
		status = operationStatus(t, bin, config, env)
	}
	logs, _, _ := r.counts()
	t.Logf("accepted=%d automatic=%d pending=%v draining=%v admission=%s elapsed=%s", n, logs, status["pending"], status["draining"], admit, time.Since(start))
	if logs != n {
		t.Error("queue stalled before automatic delivery completed")
		runFlush(t, bin, config, env)
		logs, _, _ = r.counts()
		t.Logf("after explicit flush=%d", logs)
	}
	if logs != n {
		t.Fatal("did not recover full batch")
	}
}

func complexityStarts(n int) string {
	var b strings.Builder
	for i := 0; i < n; i++ {
		fmt.Fprintf(&b, `{"id":"e%d","run":"r%d","op":"start","at":"2026-01-01T00:00:00Z","attempt":"job","actor":"worker"}`+"\n", i, i)
	}
	return b.String()
}
