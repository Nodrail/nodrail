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
	"strings"
	"sync"
	"testing"
	"time"

	clogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	cmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	ctrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonv1 "go.opentelemetry.io/proto/otlp/common/v1"
	logsdata "go.opentelemetry.io/proto/otlp/logs/v1"
	tracedata "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

type scriptReceiver struct {
	mu      sync.Mutex
	logs    []*clogs.ExportLogsServiceRequest
	traces  []*ctrace.ExportTraceServiceRequest
	metrics []*cmetrics.ExportMetricsServiceRequest
}

func (r *scriptReceiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	body, err := io.ReadAll(io.LimitReader(req.Body, 4<<20))
	if err != nil {
		http.Error(w, "bad body", 400)
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	switch req.URL.Path {
	case "/v1/logs":
		m := new(clogs.ExportLogsServiceRequest)
		if proto.Unmarshal(body, m) != nil {
			http.Error(w, "bad protobuf", 400)
			return
		}
		r.logs = append(r.logs, m)
	case "/v1/traces":
		m := new(ctrace.ExportTraceServiceRequest)
		if proto.Unmarshal(body, m) != nil {
			http.Error(w, "bad protobuf", 400)
			return
		}
		r.traces = append(r.traces, m)
	case "/v1/metrics":
		m := new(cmetrics.ExportMetricsServiceRequest)
		if proto.Unmarshal(body, m) != nil {
			http.Error(w, "bad protobuf", 400)
			return
		}
		r.metrics = append(r.metrics, m)
	default:
		http.NotFound(w, req)
		return
	}
	w.Header().Set("Content-Type", "application/x-protobuf")
	w.WriteHeader(http.StatusOK)
}

func buildScriptCLI(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "nodrail")
	cmd := exec.Command("go", "build", "-o", bin, "../cmd/nodrail")
	cmd.Env = os.Environ()
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build CLI: %v: %s", err, out)
	}
	return bin
}

func scriptTestEnv(t *testing.T, endpoint, state, revision string) []string {
	t.Helper()
	return append(os.Environ(), "NODRAIL_OTLP_ENDPOINT="+endpoint, "NODRAIL_STATE_DIR="+state, "SAMPLE_WORK=demo-42", "SAMPLE_PRIVATE=CANARY_PRIVATE", "SAMPLE_REV="+revision, "XDG_STATE_HOME="+filepath.Join(t.TempDir(), "home-state"), "NODRAIL_CONFIG=")
}

func replaceEnv(env []string, name, value string) []string {
	out := make([]string, 0, len(env)+1)
	prefix := name + "="
	for _, entry := range env {
		if !strings.HasPrefix(entry, prefix) {
			out = append(out, entry)
		}
	}
	return append(out, prefix+value)
}

func runRecord(t *testing.T, bin, config string, env []string, input string) []map[string]any {
	t.Helper()
	cmd := exec.Command(bin, "record", "--config", config)
	cmd.Env = env
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.CombinedOutput()
	if err != nil && exitStatus(err) != 2 {
		t.Fatalf("record: %v: %s", err, out)
	}
	var acks []map[string]any
	s := bufio.NewScanner(bytes.NewReader(out))
	for s.Scan() {
		var v map[string]any
		if err := json.Unmarshal(s.Bytes(), &v); err != nil {
			t.Fatalf("invalid ack %q: %v", s.Text(), err)
		}
		acks = append(acks, v)
	}
	if err := s.Err(); err != nil {
		t.Fatal(err)
	}
	return acks
}

func exitStatus(err error) int {
	if e, ok := err.(*exec.ExitError); ok {
		return e.ExitCode()
	}
	return -1
}

func runFlush(t *testing.T, bin, config string, env []string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "flush", "--config", config)
	cmd.Env = env
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("flush: %v: %s", err, out)
	}
}

func waitForDrain(t *testing.T, bin, config string, env []string) {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		cmd := exec.Command(bin, "status", "--config", config)
		cmd.Env = env
		out, err := cmd.Output()
		if err == nil {
			var state struct {
				Inbox    int  `json:"inbox_pending"`
				Held     int  `json:"inbox_held"`
				Failed   bool `json:"inbox_write_failed"`
				Pending  int  `json:"pending"`
				Inflight int  `json:"inflight"`
				Draining bool `json:"draining"`
			}
			if json.Unmarshal(out, &state) == nil && state.Inbox == 0 && state.Held == 0 && !state.Failed && state.Pending == 0 && state.Inflight == 0 && !state.Draining {
				return
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("automatic delivery did not drain before test deadline")
}

func writeFixtureConfig(t *testing.T, name string) string {
	t.Helper()
	src := filepath.Join("..", "testdata", name)
	b, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(t.TempDir(), name)
	if err = os.WriteFile(dst, b, 0600); err != nil {
		t.Fatal(err)
	}
	return dst
}

func (r *scriptReceiver) counts() (logs, spans, metrics int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, v := range r.logs {
		for _, resource := range v.ResourceLogs {
			for _, scope := range resource.ScopeLogs {
				logs += len(scope.LogRecords)
			}
		}
	}
	for _, v := range r.traces {
		for _, resource := range v.ResourceSpans {
			for _, scope := range resource.ScopeSpans {
				spans += len(scope.Spans)
			}
		}
	}
	instruments := make(map[string]bool)
	for _, v := range r.metrics {
		for _, resource := range v.ResourceMetrics {
			for _, scope := range resource.ScopeMetrics {
				for _, metric := range scope.Metrics {
					instruments[metric.Name] = true
				}
			}
		}
	}
	metrics = len(instruments)
	return
}

func (r *scriptReceiver) allBytes() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	var b bytes.Buffer
	for _, v := range r.logs {
		x, _ := proto.Marshal(v)
		b.Write(x)
	}
	for _, v := range r.traces {
		x, _ := proto.Marshal(v)
		b.Write(x)
	}
	for _, v := range r.metrics {
		x, _ := proto.Marshal(v)
		b.Write(x)
	}
	return b.Bytes()
}

type metricTotals struct {
	Count   uint64
	Sum     float64
	Buckets []uint64
	Labels  map[string]float64
}

func (r *scriptReceiver) metricSummary() map[string]metricTotals {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := map[string]metricTotals{}
	for _, req := range r.metrics {
		for _, resource := range req.ResourceMetrics {
			for _, scope := range resource.ScopeMetrics {
				for _, metric := range scope.Metrics {
					total := out[metric.Name]
					if h := metric.GetHistogram(); h != nil {
						for _, p := range h.DataPoints {
							total.Count += p.Count
							total.Sum += p.GetSum()
							if len(total.Buckets) == 0 {
								total.Buckets = make([]uint64, len(p.BucketCounts))
							}
							for i, n := range p.BucketCounts {
								total.Buckets[i] += n
							}
						}
					}
					if s := metric.GetSum(); s != nil {
						for _, p := range s.DataPoints {
							value := float64(p.GetAsInt())
							if p.GetAsInt() == 0 {
								value = p.GetAsDouble()
							}
							total.Sum += value
							label := ""
							for _, a := range p.Attributes {
								if a.Value.GetValue() != nil && a.Value.GetStringValue() != "" {
									label = a.Value.GetStringValue()
								}
							}
							if label != "" {
								if total.Labels == nil {
									total.Labels = map[string]float64{}
								}
								total.Labels[label] += value
							}
						}
					}
					out[metric.Name] = total
				}
			}
		}
	}
	return out
}

func protoAttr(attributes []*commonv1.KeyValue, name string) *commonv1.AnyValue {
	for _, a := range attributes {
		if a.Key == name {
			return a.Value
		}
	}
	return nil
}

func TestScriptFixtureProjectsAndExportsExpectedSignals(t *testing.T) {
	r := new(scriptReceiver)
	server := httptest.NewServer(r)
	defer server.Close()
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	input, err := os.ReadFile(filepath.Join("..", "testdata", "script.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	env := scriptTestEnv(t, server.URL, filepath.Join(t.TempDir(), "state"), "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	acks := runRecord(t, bin, config, env, string(input))
	if len(acks) != 15 {
		t.Fatalf("got %d acks, want 15", len(acks))
	}
	for i, ack := range acks {
		if ack["status"] != "accepted" {
			t.Fatalf("line %d ack: %#v", i+1, ack)
		}
	}
	refs := map[string]string{}
	for name, index := range map[string]int{"lead": 0, "a": 1, "b": 2, "probe1": 7, "c": 10} {
		value, ok := acks[index]["attempt"].(string)
		if !ok || value == "" {
			t.Fatalf("line %d missing attempt ref: %#v", index+1, acks[index])
		}
		refs[name] = value
	}
	waitForDrain(t, bin, config, env)
	logs, spans, _ := r.counts()
	if logs != 15 || spans != 5 {
		t.Fatalf("signals logs=%d spans=%d; want 15,5", logs, spans)
	}
	totals := r.metricSummary()
	if len(totals) != 4 || totals["sample.claims"].Labels["ready"] != 2 || totals["sample.claims"].Labels["redo"] != 1 || totals["sample.units"].Sum != 17 {
		t.Fatalf("counter totals: %#v", totals)
	}
	issues, elapsed := totals["sample.issues"], totals["sample.elapsed"]
	if issues.Count != 3 || issues.Sum != 4 || fmt.Sprint(issues.Buckets) != "[1 1 1 0]" {
		t.Fatalf("issues histogram: %#v", issues)
	}
	if elapsed.Count != 5 || elapsed.Sum != 1580 || fmt.Sprint(elapsed.Buckets) != "[1 3 1 0]" {
		t.Fatalf("elapsed histogram: %#v", elapsed)
	}
	r.assertFixtureDeltas(t, "script")
	wire := r.allBytes()
	for _, forbidden := range []string{"CANARY_NOTE", "CANARY_PRIVATE", "CANARY_ADDRESS", "SAMPLE_WORK"} {
		if bytes.Contains(wire, []byte(forbidden)) {
			t.Fatalf("private sentinel %q present in OTLP payload", forbidden)
		}
	}
	// The independently concurrent makers have separate spans and the later check
	// carries its declared relation. Keep these assertions semantic, not byte based.
	r.mu.Lock()
	defer r.mu.Unlock()
	spansByRef := map[string]*tracedata.Span{}
	for _, req := range r.traces {
		for _, resource := range req.ResourceSpans {
			for _, scope := range resource.ScopeSpans {
				for _, span := range scope.Spans {
					if value := protoAttr(span.Attributes, "nodrail.attempt"); value != nil {
						spansByRef[value.GetStringValue()] = span
					}
				}
			}
		}
	}
	lead, a, b, probe, c := spansByRef[refs["lead"]], spansByRef[refs["a"]], spansByRef[refs["b"]], spansByRef[refs["probe1"]], spansByRef[refs["c"]]
	if lead == nil || a == nil || b == nil || probe == nil || c == nil {
		t.Fatalf("missing expected attempt spans: %#v", spansByRef)
	}
	if len(lead.ParentSpanId) != 0 || !bytes.Equal(a.ParentSpanId, lead.SpanId) || !bytes.Equal(b.ParentSpanId, lead.SpanId) || !bytes.Equal(probe.ParentSpanId, lead.SpanId) || !bytes.Equal(c.ParentSpanId, lead.SpanId) {
		t.Fatal("attempt spans did not preserve the declared sibling parentage")
	}
	if len(a.SpanId) == 0 || len(b.SpanId) == 0 || bytes.Equal(a.SpanId, b.SpanId) {
		t.Fatal("concurrent attempts did not receive distinct span identities")
	}
	var checkLog *logsdata.LogRecord
	for _, req := range r.logs {
		for _, resource := range req.ResourceLogs {
			for _, scope := range resource.ScopeLogs {
				for _, record := range scope.LogRecords {
					if ev := protoAttr(record.Attributes, "nodrail.event.id"); ev != nil && ev.GetStringValue() == acks[8]["event"] {
						checkLog = record
					}
				}
			}
		}
	}
	target, state := "", ""
	if checkLog != nil {
		if v := protoAttr(checkLog.Attributes, "nodrail.link.0.target"); v != nil {
			target = v.GetStringValue()
		}
		if v := protoAttr(checkLog.Attributes, "nodrail.link.0.state"); v != nil {
			state = v.GetStringValue()
		}
	}
	if target != refs["a"] || state != "resolved" {
		t.Fatalf("probe link target=%q state=%q; want attempt a (%q) resolved", target, state, refs["a"])
	}
	relation := false
	for _, link := range c.Links {
		if v := protoAttr(link.Attributes, "nodrail.relation"); v != nil && v.GetStringValue() == "repeats" {
			relation = true
		}
	}
	if !relation {
		t.Fatal("independent repeats association was not attached to c's span")
	}
	if a.Name != "nodrail.attempt" {
		t.Fatalf("span name includes unexpected data: %q", a.Name)
	}
	if got := protoAttr(a.Attributes, "nodrail.actor"); got == nil || got.GetStringValue() != "maker" {
		t.Fatalf("opt-in actor identity was not projected onto the span: %#v", a.Attributes)
	}
}

func TestWarehouseFixtureUsesTheSameBinaryAndOmitsLocalAddress(t *testing.T) {
	r := new(scriptReceiver)
	server := httptest.NewServer(r)
	defer server.Close()
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "warehouse.yaml")
	input, err := os.ReadFile(filepath.Join("..", "testdata", "warehouse.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	env := scriptTestEnv(t, server.URL, filepath.Join(t.TempDir(), "state"), "")
	acks := runRecord(t, bin, config, env, string(input))
	if len(acks) != 3 {
		t.Fatalf("got %d acks", len(acks))
	}
	waitForDrain(t, bin, config, env)
	logs, spans, _ := r.counts()
	if logs != 3 || spans != 1 {
		t.Fatalf("warehouse signals logs=%d spans=%d", logs, spans)
	}
	mass := r.metricSummary()["warehouse.mass"]
	if mass.Count != 1 || mass.Sum != 2 || fmt.Sprint(mass.Buckets) != "[0 1 0 0]" {
		t.Fatalf("warehouse mass: %#v", mass)
	}
	r.assertFixtureDeltas(t, "alt")
	if bytes.Contains(r.allBytes(), []byte("CANARY_ADDRESS")) {
		t.Fatal("local address was exported")
	}
}

func TestInvalidScriptFixtureRejectsEveryLineWithoutLeakingData(t *testing.T) {
	r := new(scriptReceiver)
	server := httptest.NewServer(r)
	defer server.Close()
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	input, err := os.ReadFile(filepath.Join("..", "testdata", "invalid.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	env := scriptTestEnv(t, server.URL, filepath.Join(t.TempDir(), "state"), "")
	acks := runRecord(t, bin, config, env, string(input))
	if len(acks) != 7 {
		t.Fatalf("got %d acks", len(acks))
	}
	for i, a := range acks {
		if a["status"] != "rejected" || a["code"] == nil {
			t.Fatalf("line %d ack: %#v", i+1, a)
		}
	}
	runFlush(t, bin, config, env)
	logs, spans, metrics := r.counts()
	if logs+spans+metrics != 0 {
		t.Fatalf("invalid input exported signals: %d %d %d", logs, spans, metrics)
	}
}

func TestRootScriptCanPropagateAcknowledgedTraceContext(t *testing.T) {
	r := new(scriptReceiver)
	server := httptest.NewServer(r)
	defer server.Close()
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	state1, state2 := filepath.Join(t.TempDir(), "one"), filepath.Join(t.TempDir(), "two")
	first := `{"id":"root-start","at":"2026-01-01T00:00:00Z","run":"run-one","attempt":"a","op":"start","actor":"worker"}` + "\n"
	a := runRecord(t, bin, config, scriptTestEnv(t, server.URL, state1, ""), first)
	if len(a) != 1 || a[0]["traceparent"] == nil {
		t.Fatalf("start ack lacks traceparent: %#v", a)
	}
	parent, ok := a[0]["traceparent"].(string)
	if !ok {
		t.Fatalf("invalid traceparent ack: %#v", a[0])
	}
	second := fmt.Sprintf("{\"id\":\"remote-start\",\"at\":\"2026-01-01T00:00:01Z\",\"run\":\"run-two\",\"attempt\":\"b\",\"op\":\"start\",\"actor\":\"worker\",\"traceparent\":%q}\n", parent) + `{"id":"remote-end","at":"2026-01-01T00:00:02Z","run":"run-two","attempt":"b","op":"end"}` + "\n"
	if got := runRecord(t, bin, config, scriptTestEnv(t, server.URL, state2, ""), second); len(got) != 2 || got[0]["status"] != "accepted" {
		t.Fatalf("remote records: %#v", got)
	}
	env2 := scriptTestEnv(t, server.URL, state2, "")
	waitForDrain(t, bin, config, env2)
	r.mu.Lock()
	defer r.mu.Unlock()
	var found bool
	for _, req := range r.traces {
		for _, res := range req.ResourceSpans {
			for _, scope := range res.ScopeSpans {
				for _, span := range scope.Spans {
					if fmt.Sprintf("00-%x-%x-%02x", span.TraceId, span.ParentSpanId, span.Flags) == parent {
						found = true
					}
				}
			}
		}
	}
	if !found {
		t.Fatal("remote span did not preserve the acknowledged trace and parent context")
	}
}

func TestRevisionIsCapturedAtAttemptStartAndDriftIsReported(t *testing.T) {
	r := new(scriptReceiver)
	server := httptest.NewServer(r)
	defer server.Close()
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	state := filepath.Join(t.TempDir(), "state")
	rev1 := "sha256:" + strings.Repeat("a", 64)
	rev2 := "sha256:" + strings.Repeat("b", 64)
	env1 := scriptTestEnv(t, server.URL, state, rev1)
	start := `{"id":"rev-start","at":"2026-01-01T00:00:00Z","run":"rev-run","attempt":"a","op":"start","actor":"worker"}` + "\n"
	if got := runRecord(t, bin, config, env1, start); len(got) != 1 || got[0]["status"] != "accepted" {
		t.Fatalf("start ack: %#v", got)
	}
	env2 := replaceEnv(env1, "SAMPLE_REV", rev2)
	end := `{"id":"rev-end","at":"2026-01-01T00:00:01Z","run":"rev-run","attempt":"a","op":"end"}` + "\n"
	if got := runRecord(t, bin, config, env2, end); len(got) != 1 || got[0]["status"] != "accepted" {
		t.Fatalf("end ack: %#v", got)
	}
	waitForDrain(t, bin, config, env2)
	r.mu.Lock()
	defer r.mu.Unlock()
	seen := 0
	drift := false
	for _, req := range r.logs {
		for _, resource := range req.ResourceLogs {
			for _, scope := range resource.ScopeLogs {
				for _, record := range scope.LogRecords {
					if value := protoAttr(record.Attributes, "nodrail.revision"); value != nil {
						seen++
						if value.GetStringValue() != rev1 {
							t.Fatalf("revision changed mid-attempt: %q", value.GetStringValue())
						}
					}
					if value := protoAttr(record.Attributes, "nodrail.context.drift"); value != nil && value.GetBoolValue() {
						drift = true
					}
				}
			}
		}
	}
	if seen != 2 || !drift {
		t.Fatalf("revision records=%d drift=%v; want two original revisions and drift", seen, drift)
	}
}

func TestJsonlRejectsDuplicateKeysThenContinues(t *testing.T) {
	r := new(scriptReceiver)
	server := httptest.NewServer(r)
	defer server.Close()
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	input := `{"id":"dup","id":"changed","at":"2026-01-01T00:00:00Z","run":"r","attempt":"a","op":"start","actor":"worker"}` + "\n"
	input += `{"id":"unknown","at":"2026-01-01T00:00:00Z","run":"r","attempt":"a","op":"start","actor":"worker","surprise":"CANARY"}` + "\n"
	input += `{"id":"start","at":"2026-01-01T00:00:00Z","run":"r","attempt":"a","op":"start","actor":"worker"}` + "\n"
	input += `{"id":"end","at":"2026-01-01T00:00:01Z","run":"r","attempt":"a","op":"end"}` + "\n"
	env := scriptTestEnv(t, server.URL, filepath.Join(t.TempDir(), "state"), "")
	acks := runRecord(t, bin, config, env, input)
	if len(acks) != 4 || acks[0]["code"] != "duplicate_json_key" || acks[1]["code"] != "unexpected_field" || acks[2]["status"] != "accepted" || acks[3]["status"] != "accepted" {
		t.Fatalf("line acknowledgements: %#v", acks)
	}
	waitForDrain(t, bin, config, env)
	logs, spans, _ := r.counts()
	if logs != 2 || spans != 1 {
		t.Fatalf("after per-line rejects: logs=%d spans=%d", logs, spans)
	}
	if bytes.Contains(r.allBytes(), []byte("CANARY")) {
		t.Fatal("rejected input reached the receiver")
	}
}

func TestDeclaredRecipeRenamesAndEnvelopeFieldCollisions(t *testing.T) {
	r := new(scriptReceiver)
	server := httptest.NewServer(r)
	defer server.Close()
	bin := buildScriptCLI(t)
	b, err := os.ReadFile(filepath.Join("..", "testdata", "nodrail.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	replacements := [][2]string{
		{"project: sample", "project: alpha"}, {"shapes:\n  claim:", "shapes:\n  statement:"}, {"sources:\n  report:", "sources:\n  ledger:"}, {"shape: claim", "shape: statement"},
		{"report: {class: receipt, shape: statement}", "ledger: {class: receipt, shape: statement}"},
		{"maker: report", "artisan: ledger"},
		{"source: report", "source: ledger"},
		{"decision", "verdict"}, {"ready", "green"}, {"redo", "retry"}, {"issues", "gaps"}, {"note", "memo"},
		{"sample.claims", "alpha.actions"}, {"sample.issues", "alpha.gaps"}, {"sample.gaps", "alpha.gaps"}, {"sample.elapsed", "alpha.elapsed"}, {"sample.units", "alpha.units"},
		{"by: [verdict]", "by: [verdict]"}, {"checks", "audits"}, {"repeats", "again"}, {"passes_to", "routes"},
	}
	text := string(b)
	for _, pair := range replacements {
		text = strings.ReplaceAll(text, pair[0], pair[1])
	}
	// These are ordinary customer fields. Their spelling must not collide with
	// the protocol envelope because they remain nested under data.
	needle := "  statement:\n    fields:\n"
	insert := needle + "      id: {type: string, share: export}\n      source: {type: string, share: export}\n      attempt: {type: string, share: export}\n      actor: {type: string, share: export}\n"
	if !strings.Contains(text, needle) {
		t.Fatal("transformed recipe shape not found")
	}
	text = strings.Replace(text, needle, insert, 1)
	config := filepath.Join(t.TempDir(), "renamed.yaml")
	if err = os.WriteFile(config, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	input := `{"id":"event-1","at":"2026-01-01T00:00:00Z","run":"r","attempt":"a","op":"start","actor":"artisan"}` + "\n"
	input += `{"id":"event-2","at":"2026-01-01T00:00:00.010Z","run":"r","attempt":"a","op":"record","source":"ledger","data":{"id":"customer-id","source":"customer-source","attempt":"customer-attempt","actor":"customer-actor","verdict":"green","gaps":0,"memo":"CANARY_MEMO"}}` + "\n"
	input += `{"id":"event-3","at":"2026-01-01T00:00:00.020Z","run":"r","attempt":"a","op":"end"}` + "\n"
	env := scriptTestEnv(t, server.URL, filepath.Join(t.TempDir(), "state"), "")
	acks := runRecord(t, bin, config, env, input)
	if len(acks) != 3 || acks[1]["status"] != "accepted" {
		t.Fatalf("renamed recipe acknowledgements: %#v", acks)
	}
	waitForDrain(t, bin, config, env)
	totals := r.metricSummary()
	if totals["alpha.actions"].Labels["green"] != 1 || totals["alpha.gaps"].Count != 1 || totals["alpha.gaps"].Sum != 0 || fmt.Sprint(totals["alpha.gaps"].Buckets) != "[1 0 0 0]" {
		t.Fatalf("renamed measurements: %#v", totals)
	}
	if bytes.Contains(r.allBytes(), []byte("CANARY_MEMO")) {
		t.Fatal("renamed local field leaked")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	var observed bool
	roleObserved := false
	for _, req := range r.traces {
		for _, resource := range req.ResourceSpans {
			for _, scope := range resource.ScopeSpans {
				for _, span := range scope.Spans {
					if actor := protoAttr(span.Attributes, "nodrail.actor"); actor != nil && actor.GetStringValue() == "artisan" {
						roleObserved = true
					}
				}
			}
		}
	}
	for _, req := range r.logs {
		for _, resource := range req.ResourceLogs {
			for _, scope := range resource.ScopeLogs {
				for _, record := range scope.LogRecords {
					event := protoAttr(record.Attributes, "nodrail.event.id")
					if event == nil || event.GetStringValue() != acks[1]["event"] {
						continue
					}
					src := protoAttr(record.Attributes, "nodrail.source")
					if src == nil || src.GetStringValue() != "ledger" {
						t.Fatalf("protocol source was not the declared binding: %#v", record.Attributes)
					}
					body := record.Body.GetKvlistValue()
					if body == nil {
						t.Fatal("shared data missing from structured log body")
					}
					fields := map[string]string{}
					for _, kv := range body.Values {
						fields[kv.Key] = kv.Value.GetStringValue()
					}
					if fields["id"] != "customer-id" || fields["source"] != "customer-source" || fields["attempt"] != "customer-attempt" || fields["actor"] != "customer-actor" {
						t.Fatalf("customer envelope-like fields were lost: %#v", fields)
					}
					observed = true
				}
			}
		}
	}
	if !observed {
		t.Fatal("renamed record was not found in OTLP logs")
	}
	if !roleObserved {
		t.Fatal("renamed role was not exported as a declared actor name")
	}
}

func TestConfigEndpointErrorsAreSanitized(t *testing.T) {
	// Keep this black-box endpoint check tied to validate's safe diagnostic.
	bin := buildScriptCLI(t)
	config := writeFixtureConfig(t, "nodrail.yaml")
	b, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	bad := strings.Replace(string(b), "NODRAIL_OTLP_ENDPOINT", "NODRAIL_OTLP_TOKEN", 1)
	if err = os.WriteFile(config, []byte(bad), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "validate", "--config", config)
	cmd.Env = os.Environ()
	out, err := cmd.CombinedOutput()
	if err == nil || bytes.Contains(out, []byte("CANARY")) {
		t.Fatalf("expected safe validation error, err=%v output=%q", err, out)
	}
}

var _ http.Handler = (*scriptReceiver)(nil)
