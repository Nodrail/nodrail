package tests

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestSchemaCommand(t *testing.T) {
	bin := buildScriptCLI(t)
	cfg, err := filepath.Abs("../examples/structured/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(t.TempDir(), "state")
	run := func(code string, args ...string) []byte {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"schema"}, args...)...)
		cmd.Env = []string{"NODRAIL_CONFIG=" + cfg, "NODRAIL_STATE_DIR=" + state, "NODRAIL_OTLP_ENDPOINT=invalid"}
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if code == "" && err != nil || code != "" && (err == nil || len(out) > 0 || !strings.Contains(stderr.String(), code)) {
			t.Fatalf("%v: %v %s %s", args, err, out, stderr.String())
		}
		return out
	}
	out := run("", "review_result")
	if !bytes.Equal(out, run("", "review_result", "--config", cfg)) {
		t.Fatal("schema differs between invocations")
	}
	var got, want any
	expected := `{"type":"object","additionalProperties":false,
 "required":["blocking_findings","category","summary","verdict","verified"],
 "properties":{
 "verdict":{"type":"string","enum":["SHIP","SHIP-WITH-DEBT","FIX-FIRST","BLOCKED"]},
 "summary":{"type":"string"},"verified":{"type":"boolean"},
 "blocking_findings":{"type":"integer"},
 "category":{"type":["string","null"],"enum":["correctness","environment",null]}}}`
	if json.Unmarshal(out, &got) != nil || json.Unmarshal([]byte(expected), &want) != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("unexpected schema: %s", out)
	}
	run("unknown_source", "other")
	run("invalid_arguments")
	run("invalid_arguments", "--config", cfg)
	run("invalid_arguments", "review_result", "other")
	run("invalid_arguments", "review_result", "--config", cfg, "--config", cfg)
	other := filepath.Join(t.TempDir(), "sample.yaml")
	if err := os.WriteFile(other, []byte(`version: 1
project: sample
exporter: {protocol: otlp-http-protobuf, endpoint_env: SAMPLE_URL}
shapes:
  size: {fields: {ratio: {type: number, optional: true}}}
  empty: {fields: {}}
sources:
  scale: {class: evidence, shape: size}
  pulse: {class: event, shape: empty}
`), 0600); err != nil {
		t.Fatal(err)
	}
	for src, expected := range map[string]string{
		"scale": `{"type":"object","properties":{"ratio":{"type":["number","null"]}},"required":["ratio"],"additionalProperties":false}`,
		"pulse": `{"type":"object","properties":{},"required":[],"additionalProperties":false}`,
	} {
		raw := run("", src, "--config", other)
		var actual, want any
		if json.Unmarshal(raw, &actual) != nil || json.Unmarshal([]byte(expected), &want) != nil || !reflect.DeepEqual(actual, want) {
			t.Fatalf("unexpected %s schema: %s", src, raw)
		}
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatalf("schema touched state: %v", err)
	}
}

func TestSchemaReceipts(t *testing.T) {
	bin := buildScriptCLI(t)
	cfg, err := filepath.Abs("../examples/structured/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	r := new(scriptReceiver)
	srv := httptest.NewServer(r)
	defer srv.Close()
	env := []string{"NODRAIL_CONFIG=" + cfg, "NODRAIL_OTLP_ENDPOINT=" + srv.URL, "NODRAIL_STATE_DIR=" + filepath.Join(t.TempDir(), "state")}
	invoke := func(run, body string, valid bool, args ...string) {
		t.Helper()
		cmd := exec.Command(bin, append(args, "--run", run, "--attempt", "a")...)
		cmd.Env = env
		cmd.Stdin = strings.NewReader(body)
		out, err := cmd.CombinedOutput()
		if valid != (err == nil) || !valid && exitStatus(err) != 2 {
			t.Fatalf("%s %v: %v %s", run, args, err, out)
		}
	}
	cases := []struct {
		name, verdict, category string
		findings                int
		verified                bool
	}{
		{"clean", "SHIP", "", 0, true},
		{"fix", "FIX-FIRST", "correctness", 1, true},
		{"debt", "SHIP-WITH-DEBT", "", 0, true},
		{"blocked", "BLOCKED", "environment", 0, false},
	}
	var private []string
	var clean string
	for _, c := range cases {
		var category any
		if c.category != "" {
			category = c.category
		}
		expected := map[string]any{"verdict": c.verdict, "blocking_findings": float64(c.findings), "verified": c.verified, "category": category, "summary": "CANARY_PRIVATE_" + c.name}
		raw, err := json.Marshal(expected)
		if err != nil {
			t.Fatal(err)
		}
		if dir := os.Getenv("NODRAIL_TEST_SCHEMA_RESULTS"); dir != "" {
			raw, err = os.ReadFile(filepath.Join(dir, c.name+".json"))
			if err != nil {
				t.Fatal(err)
			}
			var actual map[string]any
			if json.Unmarshal(raw, &actual) != nil {
				t.Fatalf("%s: invalid JSON", c.name)
			}
			summary, ok := actual["summary"].(string)
			expected["summary"] = summary
			if !ok || summary == "" || !reflect.DeepEqual(actual, expected) {
				t.Fatalf("%s: unexpected review fields", c.name)
			}
		}
		private = append(private, expected["summary"].(string))
		invoke(c.name, "", true, "stage", "start", "review", "--actor", "reviewer")
		if c.name == "clean" {
			clean = strings.TrimSpace(string(raw))
			for _, bad := range []string{"", "null", "{}", strings.Replace(clean, `"SHIP"`, `"YES"`, 1),
				strings.Replace(clean, `"SHIP"`, "null", 1), strings.Replace(clean, "true", `"true"`, 1),
				strings.Replace(clean, "{", `{"extra":true,`, 1), strings.Replace(clean, "{", `{"verdict":"SHIP",`, 1)} {
				invoke(c.name, bad, false, "receipt", "review_result")
			}
		}
		invoke(c.name, string(raw), true, "receipt", "review_result")
		invoke(c.name, "", true, "stage", "end", "review")
		t.Logf("%s accepted %s", c.name, c.verdict)
	}
	// A runner can also submit a receipt as JSONL and safely replay the same event IDs.
	script := fmt.Sprintf(`{"op":"start","run":"script","attempt":"a","actor":"reviewer","stage":"review","id":"s","at":"2026-01-01T00:00:00Z"}
{"op":"record","run":"script","attempt":"a","source":"review_result","data":%s,"id":"r","at":"2026-01-01T00:00:01Z"}
{"op":"end","run":"script","attempt":"a","id":"e","at":"2026-01-01T00:00:02Z"}
`, clean)
	for _, want := range []string{"accepted", "duplicate"} {
		acks := runRecord(t, bin, cfg, env, script)
		if len(acks) != 3 {
			t.Fatalf("got %d acks", len(acks))
		}
		for _, ack := range acks {
			if ack["status"] != want {
				t.Fatalf("want %s, got %v", want, ack)
			}
		}
	}
	waitForDrain(t, bin, cfg, env)
	if logs, spans, _ := r.counts(); logs != 15 || spans != 5 {
		t.Fatalf("logs=%d spans=%d", logs, spans)
	}
	labels := r.metricSummary()["review.decisions"].Labels
	if !reflect.DeepEqual(labels, map[string]float64{"SHIP": 2, "FIX-FIRST": 1, "SHIP-WITH-DEBT": 1, "BLOCKED": 1}) {
		t.Fatalf("wrong decisions: %v", labels)
	}
	wire := r.allBytes()
	for _, s := range private {
		if bytes.Contains(wire, []byte(s)) {
			t.Fatal("summary exported")
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	seen := map[string]float64{}
	for _, q := range r.logs {
		for _, res := range q.ResourceLogs {
			for _, scope := range res.ScopeLogs {
				for _, l := range scope.LogRecords {
					if protoAttr(l.Attributes, "nodrail.source").GetStringValue() != "review_result" {
						continue
					}
					body := l.Body.GetKvlistValue().GetValues()
					verdict := protoAttr(body, "verdict").GetStringValue()
					seen[verdict]++
					for _, c := range cases {
						if verdict != c.verdict {
							continue
						}
						category := protoAttr(body, "category")
						count, verified := protoAttr(body, "blocking_findings"), protoAttr(body, "verified")
						if protoAttr(body, "summary") != nil || (category == nil) != (c.category == "") || category.GetStringValue() != c.category ||
							count == nil || count.GetIntValue() != int64(c.findings) || verified == nil || verified.GetBoolValue() != c.verified {
							t.Fatalf("bad projection for %s", verdict)
						}
					}
				}
			}
		}
	}
	if !reflect.DeepEqual(seen, labels) {
		t.Fatalf("log/metric mismatch %v vs %v", seen, labels)
	}
}
