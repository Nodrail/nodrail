package tests

import (
	"fmt"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Require an exact reconciliation of successes, explicit backpressure and
// delivered records. Retry only a known pre-commit lock rejection.
func TestComplexityStageWriters(t *testing.T) {
	complexityOptIn(t)
	bin := buildScriptCLI(t)
	cfg, err := filepath.Abs("../examples/stages/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range []int{8, 32, 64, 128} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			r := new(scriptReceiver)
			srv := httptest.NewServer(r)
			defer srv.Close()
			env := []string{"NODRAIL_CONFIG=" + cfg, "NODRAIL_OTLP_ENDPOINT=" + srv.URL, "NODRAIL_STATE_DIR=" + filepath.Join(t.TempDir(), "state")}
			for _, args := range [][]string{{"stage", "start", "review", "--actor", "reviewer"}, {"receipt", "assessment", "--data", `{"verdict":"ready"}`}, {"stage", "end", "review"}} {
				start := make(chan struct{})
				var wg sync.WaitGroup
				retry := make(chan int, n)
				run := func(i int) bool {
					cmd := exec.Command(bin, append(append([]string{}, args...), "--run", fmt.Sprintf("run-%d", i), "--attempt", "same")...)
					cmd.Env = env
					out, err := cmd.CombinedOutput()
					if exitStatus(err) == 3 && strings.TrimSpace(string(out)) == "state_unavailable" {
						return false
					}
					if err != nil {
						t.Errorf("%v #%d: %v %s", args, i, err, out)
					}
					return true
				}
				for i := range n {
					wg.Add(1)
					go func() {
						defer wg.Done()
						<-start
						if !run(i) {
							retry <- i
						}
					}()
				}
				began := time.Now()
				close(start)
				wg.Wait()
				close(retry)
				t.Logf("%v writers=%d first-pass failures=%d wall=%s", args[:2], n, len(retry), time.Since(began))
				for i := range retry {
					if !run(i) {
						t.Fatalf("sequential retry failed: %d", i)
					}
				}
				// A sender can lose the state lock under sustained contention.
				// Check recovery after its claim expires and measure resends.
				deadline := time.Now().Add(15 * time.Second)
				recovered := false
				for {
					status := operationStatus(t, bin, cfg, env)
					if status["pending"] == float64(0) && status["draining"] != true {
						break
					}
					if time.Now().After(deadline) {
						t.Fatalf("delivery stalled: %v", status)
					}
					if status["draining"] != true && status["deferred"] == float64(0) {
						recovered = true
						runFlush(t, bin, cfg, env)
					}
					time.Sleep(50 * time.Millisecond)
				}
				if recovered {
					t.Log("explicit flush needed")
				}
			}
			st := operationStatus(t, bin, cfg, env)
			c := st["counters"].(map[string]any)
			logs, spans, _ := r.counts()
			if logs != 3*n || spans != n || c["attempts_with_receipt"] != float64(n) || c["stages_completed"] != float64(n) || st["active_intervals"] != float64(0) {
				t.Fatalf("lost or duplicated data: %d logs, %d spans, %v", logs, spans, st)
			}
		})
	}
}
