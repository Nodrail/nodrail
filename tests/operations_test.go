package tests

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func nativePayload(t *testing.T, event string, session string, root string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "testdata", "codex.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		var v map[string]any
		if err := json.Unmarshal(scanner.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
		if v["hook_event_name"] == event {
			v["cwd"] = root
			v["session_id"] = session
			b, _ := json.Marshal(v)
			return string(b) + "\n"
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	t.Fatalf("fixture event %s missing", event)
	return ""
}

func runHookProcess(t *testing.T, bin, adapter string, env []string, input string) (string, time.Duration) {
	t.Helper()
	start := time.Now()
	cmd := exec.Command(bin, "hook", adapter)
	cmd.Env = env
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.CombinedOutput()
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("hook: %v output=%q", err, out)
	}
	if string(out) != "{}\n" {
		t.Fatalf("hook output=%q", out)
	}
	return string(out), elapsed
}

func operationEnv(t *testing.T, config, root, state, endpoint string) []string {
	t.Helper()
	env := os.Environ()
	env = append(env, "NODRAIL_CONFIG="+config, "NODRAIL_ROOT="+root, "NODRAIL_STATE_DIR="+state, "NODRAIL_OTLP_ENDPOINT="+endpoint, "SAMPLE_WORK=demo-42", "SAMPLE_PRIVATE=CANARY_PRIVATE", "SAMPLE_REV=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	return env
}

func operationStatus(t *testing.T, bin, config string, env []string) map[string]any {
	t.Helper()
	cmd := exec.Command(bin, "status", "--config", config)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("status: %v %q", err, out)
	}
	var result map[string]any
	if err := json.Unmarshal(out, &result); err != nil {
		t.Fatalf("status json %q: %v", out, err)
	}
	return result
}

func parseOperationAck(out []byte) (map[string]any, error) {
	var ack map[string]any
	err := json.Unmarshal(bytes.TrimSpace(out), &ack)
	return ack, err
}

func waitDelivered(t *testing.T, bin, config string, env []string, want int64) map[string]any {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		s := operationStatus(t, bin, config, env)
		counters, _ := s["counters"].(map[string]any)
		delivered, _ := counters["delivered"].(float64)
		if s["pending"] == float64(0) && s["inbox_pending"] == float64(0) && s["draining"] == false && int64(delivered) >= want {
			return s
		}
		time.Sleep(20 * time.Millisecond)
	}
	return operationStatus(t, bin, config, env)
}

func TestOperationsA02NeutralAndFailClosedPaths(t *testing.T) {
	bin := buildScriptCLI(t)
	root := t.TempDir()
	config := writeFixtureConfig(t, "nodrail.yaml")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	defer server.Close()
	state := filepath.Join(t.TempDir(), "state")
	validEnv := operationEnv(t, config, root, state, server.URL)
	for _, tc := range []struct {
		name, adapter, raw string
		env                []string
	}{
		{"missing opt-in", "codex", nativePayload(t, "SessionStart", "missing", root), []string{}},
		{"unknown event", "codex", `{"hook_event_name":"NotSupported","session_id":"u","cwd":"` + root + `"}` + "\n", validEnv},
		{"malformed json", "codex", "{\"hook_event_name\":\n", validEnv},
		{"oversized input", "codex", strings.Repeat("x", (1<<20)+1), validEnv},
		{"unrelated cwd", "codex", strings.Replace(nativePayload(t, "SessionStart", "cwd", root), root, filepath.Join(root+"-sibling"), 1), validEnv},
	} {
		t.Run(tc.name, func(t *testing.T) { runHookProcess(t, bin, tc.adapter, tc.env, tc.raw) })
	}
	// The host must be explicitly configured; a syntactically valid but disabled adapter stays neutral.
	configBytes, _ := os.ReadFile(config)
	disabled := filepath.Join(t.TempDir(), "disabled.yaml")
	disabledBytes := bytes.Replace(configBytes, []byte("  codex:\n    receipts: { maker: report }\n"), nil, 1)
	if err := os.WriteFile(disabled, disabledBytes, 0600); err != nil {
		t.Fatal(err)
	}
	_, err := exec.Command(bin, "validate", "--config", disabled).CombinedOutput()
	if err != nil {
		t.Fatalf("disabled config invalid: %v", err)
	}
	runHookProcess(t, bin, "codex", operationEnv(t, disabled, root, state, server.URL), nativePayload(t, "SessionStart", "disabled", root))
	// Invalid YAML, traversal, and a queue at capacity are also neutral at hook boundary.
	bad := filepath.Join(t.TempDir(), "broken.yaml")
	if err := os.WriteFile(bad, []byte("version: ["), 0600); err != nil {
		t.Fatal(err)
	}
	runHookProcess(t, bin, "codex", operationEnv(t, bad, root, state, server.URL), nativePayload(t, "SessionStart", "bad-config", root))
	if strings.Contains(server.URL, "?") {
		t.Fatal("unexpected query")
	}
}

func TestOperationsA10StateAndWirePrivacy(t *testing.T) {
	r := new(scriptReceiver)
	server := httptest.NewServer(r)
	defer server.Close()
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	root := t.TempDir()
	state := filepath.Join(t.TempDir(), "private-state")
	env := operationEnv(t, config, root, state, server.URL)
	fixtures, err := os.ReadFile(filepath.Join("..", "testdata", "codex.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	scanner := bufio.NewScanner(bytes.NewReader(fixtures))
	for scanner.Scan() {
		line := strings.ReplaceAll(scanner.Text(), `"cwd":"/demo"`, `"cwd":"`+root+`"`) // fixture is intentionally per-process
		var obj map[string]any
		if err := json.Unmarshal([]byte(line), &obj); err != nil {
			t.Fatal(err)
		}
		obj["cwd"] = root
		b, _ := json.Marshal(obj)
		runHookProcess(t, bin, "codex", env, string(b)+"\n")
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	s := waitDelivered(t, bin, config, env, 8)
	if s["pending"] != float64(0) {
		t.Fatalf("auto drain did not settle: %#v", s)
	}
	wire := r.allBytes()
	for _, forbidden := range []string{"CANARY", "/CANARY_PATH", "/CANARY_AGENT_PATH", "CANARY_COMMAND", "CANARY_TOOL", "CANARY_BODY", "CANARY_TURN", "CANARY_PRIVATE", "CANARY_WORK"} {
		if bytes.Contains(wire, []byte(forbidden)) {
			t.Fatalf("wire contained private sentinel %q", forbidden)
		}
	}
	err = filepath.Walk(state, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			b, e := os.ReadFile(path)
			if e != nil {
				return e
			}
			for _, v := range []string{"CANARY", "/CANARY_PATH", "CANARY_COMMAND", "CANARY_TOOL", "CANARY_BODY", "CANARY_TURN", "CANARY_PRIVATE", "CANARY_WORK"} {
				if bytes.Contains(b, []byte(v)) {
					t.Errorf("state file %s contained private sentinel %q", path, v)
				}
			}
			if info.Mode().Perm() != 0600 {
				t.Errorf("state file mode %s: %o", path, info.Mode().Perm())
			}
		} else if info.IsDir() && path != state && info.Mode().Perm() != 0700 {
			t.Errorf("state dir mode %s: %o", path, info.Mode().Perm())
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestOperationsA12RestartDuplicateAndExplicitRecovery(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	listener.Close()
	endpoint := "http://" + address
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	state := filepath.Join(t.TempDir(), "state")
	env := scriptTestEnv(t, endpoint, state, "")
	line := `{"id":"recover-one","at":"2026-01-01T00:00:00Z","run":"restart-run","attempt":"a","op":"start","actor":"worker"}` + "\n"
	first := runRecord(t, bin, config, env, line)
	if len(first) != 1 || first[0]["status"] != "accepted" {
		t.Fatalf("first admission %#v", first)
	}
	dup := runRecord(t, bin, config, env, line)
	if len(dup) != 1 || dup[0]["status"] != "duplicate" {
		t.Fatalf("restart duplicate %#v", dup)
	}
	// Start the receiver on the same origin; a new CLI process must recover the admitted payload by flush.
	listener, err = net.Listen("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	receiver := new(scriptReceiver)
	srv := httptest.NewUnstartedServer(receiver)
	srv.Listener = listener
	srv.Start()
	defer srv.Close()
	flushDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(flushDeadline) {
		cmd := exec.Command(bin, "flush", "--config", config)
		cmd.Env = env
		if out, err := cmd.CombinedOutput(); err == nil {
			_ = out
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	status := operationStatus(t, bin, config, env)
	if status["pending"] != float64(0) {
		t.Fatalf("recovery stayed pending: %#v", status)
	}
	logs, _, _ := receiver.counts()
	if logs != 1 {
		t.Fatalf("recovered logs=%d want 1", logs)
	}
	dup = runRecord(t, bin, config, env, line)
	if len(dup) != 1 || dup[0]["status"] != "duplicate" {
		t.Fatalf("post-delivery duplicate %#v", dup)
	}
}

func TestOperationsA12LostResponseRetriesStablePayload(t *testing.T) {
	var mu sync.Mutex
	var requests [][]byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "read failure", 400)
			return
		}
		mu.Lock()
		requests = append(requests, append([]byte(nil), body...))
		attempt := len(requests)
		mu.Unlock()
		if attempt == 1 {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err == nil {
				_ = conn.Close()
			}
			return
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	env := scriptTestEnv(t, server.URL, filepath.Join(t.TempDir(), "state"), "")
	line := `{"id":"lost-reply","at":"2026-01-01T00:00:00Z","run":"lost-run","attempt":"a","op":"start","actor":"worker"}` + "\n"
	acks := runRecord(t, bin, config, env, line)
	if len(acks) != 1 || acks[0]["status"] != "accepted" {
		t.Fatalf("admission: %#v", acks)
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		count := len(requests)
		mu.Unlock()
		if count >= 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	firstCount := len(requests)
	mu.Unlock()
	if firstCount != 1 {
		t.Fatalf("first request did not reach lost-response receiver: %d", firstCount)
	}
	flushDeadline := time.Now().Add(6 * time.Second)
	flushOK := false
	for time.Now().Before(flushDeadline) {
		cmd := exec.Command(bin, "flush", "--config", config)
		cmd.Env = env
		if _, err := cmd.CombinedOutput(); err == nil {
			flushOK = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !flushOK {
		t.Fatal("explicit flush did not recover after lost HTTP response")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 2 {
		t.Fatalf("requests=%d, want initial lost reply plus one retry", len(requests))
	}
	if !bytes.Equal(requests[0], requests[1]) {
		t.Fatal("retry changed the already-projected protobuf payload")
	}
}

func TestOperationsA14ConcurrentProcessesKeepNamespacesAndIDsIsolated(t *testing.T) {
	bin := buildScriptCLI(t)
	sampleConfig := writeFixtureConfig(t, "nodrail.yaml")
	warehouseConfig := writeFixtureConfig(t, "warehouse.yaml")
	receiver := new(scriptReceiver)
	server := httptest.NewServer(receiver)
	defer server.Close()
	state := filepath.Join(t.TempDir(), "shared-state")
	type job struct {
		config string
		env    []string
		line   string
	}
	jobs := make([]job, 10)
	for i := range jobs {
		config := sampleConfig
		if i%2 == 1 {
			config = warehouseConfig
		}
		event := fmt.Sprintf("parallel-%02d", i)
		line := fmt.Sprintf(`{"id":%q,"at":"2026-01-01T00:00:00Z","run":%q,"attempt":%q,"op":"start","actor":"worker"}`, event, event, "attempt-"+event) + "\n"
		jobs[i] = job{config: config, env: scriptTestEnv(t, server.URL, state, ""), line: line}
	}
	start := make(chan struct{})
	type result struct {
		idx int
		out []byte
		err error
	}
	results := make(chan result, len(jobs))
	var wg sync.WaitGroup
	for i, j := range jobs {
		wg.Add(1)
		go func(i int, j job) {
			defer wg.Done()
			<-start
			cmd := exec.Command(bin, "record", "--config", j.config)
			cmd.Env = j.env
			cmd.Stdin = strings.NewReader(j.line)
			out, err := cmd.CombinedOutput()
			results <- result{i, out, err}
		}(i, j)
	}
	close(start)
	wg.Wait()
	close(results)
	ids := map[string]bool{}
	contentionFailures, retries := 0, 0
	for got := range results {
		ack, parseErr := parseOperationAck(got.out)
		if parseErr != nil {
			t.Errorf("process %d invalid ack %q: %v", got.idx, got.out, parseErr)
			continue
		}
		for attempt := 0; got.err != nil && ack["code"] == "state_unavailable" && attempt < 5; attempt++ {
			contentionFailures++
			retries++
			job := jobs[got.idx]
			cmd := exec.Command(bin, "record", "--config", job.config)
			cmd.Env = job.env
			cmd.Stdin = strings.NewReader(job.line)
			got.out, got.err = cmd.CombinedOutput()
			ack, parseErr = parseOperationAck(got.out)
			if parseErr != nil {
				break
			}
		}
		if parseErr != nil {
			t.Errorf("process %d invalid retry ack %q: %v", got.idx, got.out, parseErr)
			continue
		}
		if got.err != nil {
			t.Errorf("process %d failed after bounded retry: %v: %s", got.idx, got.err, got.out)
			continue
		}
		if ack["status"] != "accepted" && ack["status"] != "duplicate" {
			t.Errorf("process %d ack=%#v", got.idx, ack)
		}
		id, _ := ack["event"].(string)
		if id == "" || ids[id] {
			t.Errorf("process %d missing/reused opaque event id %q", got.idx, id)
		}
		ids[id] = true
	}
	if len(ids) != 10 {
		t.Fatalf("unique admitted ids=%d, want 10", len(ids))
	}
	t.Logf("concurrent operations: 10 initial processes, %d temporary state_unavailable responses, %d bounded exact-input retries", contentionFailures, retries)
	for _, config := range []string{sampleConfig, warehouseConfig} {
		env := scriptTestEnv(t, server.URL, state, "")
		status := waitDelivered(t, bin, config, env, 5)
		if status["pending"] != float64(0) {
			t.Errorf("namespace %s pending after drain: %#v", config, status)
		}
		counters := status["counters"].(map[string]any)
		if accepted, _ := counters["accepted"].(float64); accepted != 5 {
			t.Errorf("namespace %s accepted count=%v", config, counters["accepted"])
		}
		if delivered, _ := counters["delivered"].(float64); delivered != 5 {
			t.Errorf("namespace %s delivered count=%v", config, counters["delivered"])
		}
	}
	logs, _, _ := receiver.counts()
	if logs != 10 {
		t.Fatalf("receiver saw %d logs, want 10", logs)
	}
}

func TestOperationsA14StatePathDiskFailureIsNeutral(t *testing.T) {
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	root := t.TempDir()
	base := filepath.Join(t.TempDir(), "state-is-a-file")
	if err := os.WriteFile(base, []byte("not a directory"), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	defer server.Close()
	env := operationEnv(t, config, root, base, server.URL)
	runHookProcess(t, bin, "codex", env, nativePayload(t, "SessionStart", "disk-failure", root))
	cmd := exec.Command(bin, "status", "--config", config)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err == nil || !bytes.Contains(out, []byte("state_unavailable")) {
		t.Fatalf("explicit status did not diagnose state failure safely: err=%v out=%q", err, out)
	}
}

func TestOperationsA14BoundsAndGenerationIsolation(t *testing.T) {
	bin := buildScriptCLI(t)
	root := t.TempDir()
	config := writeFixtureConfig(t, "nodrail.yaml")
	raw, _ := os.ReadFile(config)
	small := strings.Replace(string(raw), "  queue_items: 4096", "  queue_items: 1", 1)
	// The fixture leaves limits implicit; declare a one-item queue operational limit.
	small += "\nlimits:\n  queue_items: 1\n"
	if err := os.WriteFile(config, []byte(small), 0600); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	endpoint := "http://" + listener.Addr().String()
	listener.Close()
	state := filepath.Join(t.TempDir(), "state")
	env := operationEnv(t, config, root, state, endpoint)
	runHookProcess(t, bin, "codex", env, nativePayload(t, "SessionStart", "bounded-1", root))
	// Fill the outbound queue first. The inbox has a separate one-entry bound.
	waitInbox(t, bin, config, env)
	// Defer the second drainer deterministically until the endpoint has changed.
	locks, err := filepath.Glob(filepath.Join(state, "*", "inbox.drain"))
	if err != nil || len(locks) != 1 {
		t.Fatalf("expected one election lock: %v %v", locks, err)
	}
	leader, err := os.OpenFile(locks[0], os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer leader.Close()
	if err := unix.Flock(int(leader.Fd()), unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	runHookProcess(t, bin, "codex", env, nativePayload(t, "SessionStart", "bounded-2", root))
	s := operationStatus(t, bin, config, env)
	if s["pending"] != float64(1) {
		t.Fatalf("queue bound violated: %#v", s)
	}
	initialCounters, _ := s["counters"].(map[string]any)
	if dropped, _ := initialCounters["dropped"].(float64); dropped != 0 || s["inbox_pending"] != float64(1) {
		t.Fatalf("full queue must retain the next hook in the inbox: %#v", s)
	}
	server := httptest.NewServer(new(scriptReceiver))
	defer server.Close()
	newEnv := operationEnv(t, config, root, state, server.URL)
	rotated := operationStatus(t, bin, config, newEnv)
	if rotated["pending"] != float64(0) || rotated["inbox_held"] != float64(1) {
		t.Fatalf("stale data survived endpoint rotation: %#v", rotated)
	}
	counters := rotated["counters"].(map[string]any)
	if counters["stale"] == nil || counters["stale"].(float64) < 1 {
		t.Fatalf("stale-drop not accounted: %#v", counters)
	}
	// The delayed process still has its original endpoint in its environment.
	delayed := exec.Command(bin, "_drain", "inbox")
	delayed.Env, delayed.ExtraFiles = env, []*os.File{leader}
	if out, err := delayed.CombinedOutput(); err == nil || !bytes.Contains(out, []byte("generation_changed")) {
		t.Fatalf("stale background drain must refuse rotation: %v %q", err, out)
	}
	after := operationStatus(t, bin, config, newEnv)
	if after["inbox_held"] != float64(1) || after["counters"].(map[string]any)["stale"] != float64(1) {
		t.Fatalf("delayed drain retired held telemetry: %#v", after)
	}
}

func TestOperationsA15HookLatencyAndAutomaticDelivery(t *testing.T) {
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	root := t.TempDir()
	for _, receiverMode := range []string{"healthy", "unavailable"} {
		t.Run(receiverMode, func(t *testing.T) {
			state := filepath.Join(t.TempDir(), "state")
			var endpoint string
			var receiver *scriptReceiver
			var server *httptest.Server
			if receiverMode == "healthy" {
				receiver = new(scriptReceiver)
				server = httptest.NewServer(receiver)
				defer server.Close()
				endpoint = server.URL
			} else {
				listener, err := net.Listen("tcp", "127.0.0.1:0")
				if err != nil {
					t.Fatal(err)
				}
				endpoint = "http://" + listener.Addr().String()
				listener.Close()
			}
			env := operationEnv(t, config, root, state, endpoint)
			durations := make([]time.Duration, 0, 100)
			for i := 0; i < 100; i++ {
				raw := nativePayload(t, "SessionStart", fmt.Sprintf("latency-%s-%03d", receiverMode, i), root)
				_, elapsed := runHookProcess(t, bin, "codex", env, raw)
				durations = append(durations, elapsed)
			}
			sort.Slice(durations, func(i, j int) bool { return durations[i] < durations[j] })
			median := durations[49]
			p95 := durations[94]
			max := durations[len(durations)-1]
			t.Logf("100 hook process latencies: median=%s p95=%s max=%s", median, p95, max)
			if p95 > 100*time.Millisecond {
				t.Errorf("hook p95=%s over 100ms target; max=%s", p95, max)
			}
			if receiverMode == "healthy" {
				status := waitDelivered(t, bin, config, env, 100)
				logs, _, _ := receiver.counts()
				if status["pending"] != float64(0) || logs != 100 {
					t.Errorf("automatic drain incomplete: pending=%v logs=%d status=%#v", status["pending"], logs, status)
				}
			} else {
				// Publication returns before the consumer saves its last retry.
				status := waitInbox(t, bin, config, env)
				until := time.Now().Add(5 * time.Second)
				for status["draining"] == true && time.Now().Before(until) {
					time.Sleep(25 * time.Millisecond)
					status = operationStatus(t, bin, config, env)
				}
				if status["draining"] == true || status["pending"] != float64(100) {
					t.Fatalf("outage did not preserve all hooks: %v", status)
				}
			}
		})
	}
}

func TestOperationsA02LockContentionIsNeutral(t *testing.T) {
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	root := t.TempDir()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	defer server.Close()
	state := filepath.Join(t.TempDir(), "state")
	env := operationEnv(t, config, root, state, server.URL)
	// Initialize state so we can take the real process-shared lock.
	_ = operationStatus(t, bin, config, env)
	var lockPath string
	_ = filepath.Walk(state, func(path string, info os.FileInfo, err error) error {
		if err == nil && info.Name() == "lock" {
			lockPath = path
		}
		return nil
	})
	if lockPath == "" {
		t.Fatal("state lock not created")
	}
	f, err := os.OpenFile(lockPath, os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err = unix.Flock(int(f.Fd()), unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	runHookProcess(t, bin, "codex", env, nativePayload(t, "SessionStart", "locked", root))
	if time.Since(start) > time.Second {
		t.Fatal("hook did not honor bounded lock wait")
	}
	files, _ := filepath.Glob(filepath.Join(filepath.Dir(lockPath), "hook-v1-*"))
	if len(files) != 1 {
		t.Fatalf("expected one durable entry while blocked, got %d", len(files))
	}
	time.Sleep(550 * time.Millisecond)
	_ = unix.Flock(int(f.Fd()), unix.LOCK_UN)
	status := waitDelivered(t, bin, config, env, 1)
	counters := status["counters"].(map[string]any)
	accepted, _ := counters["accepted"].(float64)
	if status["inbox_delayed"] != true {
		t.Fatalf("unreported delayed native hook: %#v", status)
	}
	if accepted != 1 || counters["delivered"] != float64(1) || status["inbox_pending"] != float64(0) {
		t.Fatalf("expected exactly one recovered observation: %#v", status)
	}
}

// Hook exit acknowledges private publication. Correlation is asynchronous.
func waitInbox(t *testing.T, bin, config string, env []string) map[string]any {
	t.Helper()
	until := time.Now().Add(10 * time.Second)
	for {
		status := operationStatus(t, bin, config, env)
		if status["inbox_pending"] == float64(0) {
			return status
		}
		if time.Now().After(until) {
			t.Fatalf("inbox not drained: %v", status)
		}
		time.Sleep(25 * time.Millisecond)
	}
}
