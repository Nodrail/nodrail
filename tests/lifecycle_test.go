package tests

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collectmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/protobuf/proto"
)

type liveCollector struct {
	sync.Mutex
	events, spans, metrics map[string]int
	invalid                bool
	work                   string
	adapter                string
	total                  int
}

func (c *liveCollector) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	data, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
	c.Lock()
	defer c.Unlock()
	if err != nil || r.Method != "POST" || r.Header.Get("Content-Type") != "application/x-protobuf" || r.Header.Get("Authorization") != "" || bytes.Contains(data, []byte("CANARY")) || bytes.Contains(data, []byte("marker.txt")) {
		c.invalid = true
		w.WriteHeader(400)
		return
	}
	c.total++
	switch r.URL.Path {
	case "/v1/logs":
		req := new(collectlogs.ExportLogsServiceRequest)
		if proto.Unmarshal(data, req) != nil {
			c.invalid = true
			break
		}
		for _, res := range req.ResourceLogs {
			for _, scope := range res.ScopeLogs {
				for _, log := range scope.LogRecords {
					c.events[log.EventName]++
					var work, adapter string
					for _, attr := range log.Attributes {
						if attr.Key == "nodrail.key.work" {
							work = attr.Value.GetStringValue()
						}
						if attr.Key == "nodrail.adapter" {
							adapter = attr.Value.GetStringValue()
						}
					}
					if work != c.work || adapter != c.adapter {
						c.invalid = true
					}
				}
			}
		}
	case "/v1/traces":
		req := new(collecttrace.ExportTraceServiceRequest)
		if proto.Unmarshal(data, req) != nil {
			c.invalid = true
			break
		}
		for _, res := range req.ResourceSpans {
			for _, scope := range res.ScopeSpans {
				for _, span := range scope.Spans {
					c.spans[span.Name]++
					if len(span.TraceId) != 16 || len(span.SpanId) != 8 || span.EndTimeUnixNano < span.StartTimeUnixNano {
						c.invalid = true
					}
				}
			}
		}
	case "/v1/metrics":
		req := new(collectmetrics.ExportMetricsServiceRequest)
		if proto.Unmarshal(data, req) != nil {
			c.invalid = true
			break
		}
		for _, res := range req.ResourceMetrics {
			for _, scope := range res.ScopeMetrics {
				for _, metric := range scope.Metrics {
					c.metrics[metric.Name]++
				}
			}
		}
	default:
		c.invalid = true
	}
	w.Header().Set("Content-Type", "application/x-protobuf")
	w.WriteHeader(200)
}

func collector(work string) *liveCollector {
	return &liveCollector{events: map[string]int{}, spans: map[string]int{}, metrics: map[string]int{}, work: work, adapter: "codex"}
}

func TestClaudeNativeFixtureLoopback(t *testing.T) {
	binary := buildLifeCLI(t)
	root := t.TempDir()
	const work = "demo-42"
	sink := collector(work)
	sink.adapter = "claude-code"
	remote := httptest.NewServer(sink)
	defer remote.Close()
	config := filepath.Join(root, "nodrail.yaml")
	if err := os.WriteFile(config, readLifeFixture(t, "nodrail.yaml"), 0600); err != nil {
		t.Fatal(err)
	}
	env := lifeEnv(map[string]string{"NODRAIL_CONFIG": config, "NODRAIL_ROOT": root, "NODRAIL_STATE_DIR": filepath.Join(t.TempDir(), "state"), "NODRAIL_OTLP_ENDPOINT": remote.URL, "SAMPLE_WORK": work, "SAMPLE_PRIVATE": "CANARY_PRIVATE"})
	for _, row := range bytes.Split(bytes.TrimSpace(readLifeFixture(t, "claude-code.jsonl")), []byte("\n")) {
		event := map[string]any{}
		if err := json.Unmarshal(row, &event); err != nil {
			t.Fatal(err)
		}
		event["cwd"] = root
		body, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(binary, "hook", "claude-code")
		cmd.Env, cmd.Stdin = env, bytes.NewReader(body)
		out, err := cmd.CombinedOutput()
		if err != nil || string(out) != "{}\n" {
			t.Fatalf("Claude hook response %q: %v", out, err)
		}
	}
	timedFlush(t, binary, env, sink, func() bool { return sink.total >= 11 })
	sink.Lock()
	defer sink.Unlock()
	n := 0
	for _, count := range sink.events {
		n += count
	}
	if n != 8 || sink.spans["nodrail.session"] != 1 || sink.spans["nodrail.attempt"] != 1 || sink.spans["nodrail.tool"] != 1 || sink.metrics["sample.elapsed"] != 1 || sink.invalid {
		t.Fatalf("Claude fixture mismatch: logs=%d spans=%v metrics=%v invalid=%t", n, sink.spans, sink.metrics, sink.invalid)
	}
}

func lifeEnv(values map[string]string) []string {
	values["NODRAIL_OTLP_TOKEN"] = ""
	var env []string
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if _, ok := values[key]; !ok {
			env = append(env, entry)
		}
	}
	for k, v := range values {
		env = append(env, k+"="+v)
	}
	return env
}

func buildLifeCLI(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "nodrail")
	if output, err := exec.Command("go", "build", "-o", bin, "../cmd/nodrail").CombinedOutput(); err != nil {
		t.Fatalf("build: %v: %s", err, output)
	}
	return bin
}

func readLifeFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestLocalDemo(t *testing.T) {
	binary := buildLifeCLI(t)
	root := t.TempDir()
	const work = "demo-42"
	sink := collector(work)
	remote := httptest.NewServer(sink)
	defer remote.Close()
	config := filepath.Join(root, "nodrail.yaml")
	if err := os.WriteFile(config, readLifeFixture(t, "nodrail.yaml"), 0600); err != nil {
		t.Fatal(err)
	}
	env := lifeEnv(map[string]string{"NODRAIL_CONFIG": config, "NODRAIL_ROOT": root, "NODRAIL_STATE_DIR": filepath.Join(t.TempDir(), "state"), "NODRAIL_OTLP_ENDPOINT": remote.URL, "SAMPLE_WORK": work, "SAMPLE_PRIVATE": "CANARY_PRIVATE"})
	for _, row := range bytes.Split(bytes.TrimSpace(readLifeFixture(t, "codex.jsonl")), []byte("\n")) {
		event := map[string]any{}
		if err := json.Unmarshal(row, &event); err != nil {
			t.Fatal(err)
		}
		event["cwd"] = root
		body, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(binary, "hook", "codex")
		cmd.Env, cmd.Stdin = env, bytes.NewReader(body)
		result, err := cmd.CombinedOutput()
		if err != nil || string(result) != "{}\n" {
			t.Fatalf("hook neutral response: %q, %v", result, err)
		}
	}
	timedFlush(t, binary, env, sink, func() bool { return sink.total >= 11 })
	sink.Lock()
	defer sink.Unlock()
	n := 0
	for _, count := range sink.events {
		n += count
	}
	if n != 8 || sink.spans["nodrail.session"] != 1 || sink.spans["nodrail.attempt"] != 1 || sink.spans["nodrail.tool"] != 1 || sink.metrics["sample.elapsed"] != 1 || sink.invalid {
		t.Fatalf("offline demo mismatch: logs=%d, spans=%v, metrics=%v, invalid=%t", n, sink.spans, sink.metrics, sink.invalid)
	}
	t.Logf("decoded %d logs, spans %v, metrics %v", n, sink.spans, sink.metrics)
}

func timedFlush(t *testing.T, binary string, env []string, sink *liveCollector, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(14 * time.Second)
	for time.Now().Before(deadline) {
		sink.Lock()
		finished := done()
		sink.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		if finished {
			cmd := exec.CommandContext(ctx, binary, "status")
			cmd.Env = env
			output, err := cmd.Output()
			cancel()
			var status struct {
				Pending  int
				Draining bool
			}
			if err == nil && json.Unmarshal(output, &status) == nil && status.Pending == 0 && !status.Draining {
				return
			}
			time.Sleep(30 * time.Millisecond)
			continue
		}
		cmd := exec.CommandContext(ctx, binary, "flush")
		cmd.Env = env
		_ = cmd.Run()
		cancel()
		time.Sleep(30 * time.Millisecond)
	}
}
