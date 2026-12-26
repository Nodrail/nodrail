package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fixture(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile("../../testdata/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestReloadSameSizeEdit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nodrail.yaml")
	raw := fixture(t)
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if same, err := cfg.Reload(path); err != nil || same != cfg {
		t.Fatal("unchanged file was not reused", err)
	}
	edited := strings.Replace(string(raw), "project: sample", "project: edited", 1)
	if err := os.WriteFile(path, []byte(edited), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if next, err := cfg.Reload(path); err != nil || next.Project != "edited" || cfg.Project != "sample" {
		t.Fatal("same-size edit missed or mutated the running configuration", err)
	}
}

func TestLoadFixturesAndProjectAllowlist(t *testing.T) {
	c, err := Parse(fixture(t))
	if err != nil {
		t.Fatal(err)
	}
	got, err := c.ProjectData("report", map[string]any{"decision": "ready", "issues": json.Number("0"), "note": "private"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got["decision"] != "ready" || got["issues"] != int64(0) {
		t.Fatalf("unexpected projection: %#v", got)
	}
	if _, ok := got["note"]; ok {
		t.Fatal("local field leaked")
	}
}

func TestLimitsDefaultAndExplicitZeroIsRejected(t *testing.T) {
	c, err := Parse(fixture(t))
	if err != nil {
		t.Fatal(err)
	}
	if c.Limits.QueueBytes != 16<<20 || c.Limits.QueueItems != 4096 || c.Limits.TTLSeconds != 86400 || c.Limits.ActiveItems != 4096 || c.Limits.MaxAttempts != 8 || c.Limits.LockMS != 250 {
		t.Fatalf("unexpected effective limits: %#v", c.Limits)
	}
	b := append(fixture(t), []byte("\nlimits:\n  queue_items: 0\n")...)
	if _, err = Parse(b); err == nil {
		t.Fatal("explicit zero limit accepted")
	}
	for _, limits := range []string{"queue_bytes: 33554433", "queue_items: 8193", "active_items: 4097", "max_attempts: 17", "lock_ms: 251"} {
		if _, err = Parse(append(fixture(t), []byte("\nlimits:\n  "+limits+"\n")...)); err == nil {
			t.Errorf("out of range limit accepted: %s", limits)
		}
	}
}

func TestConfigRejectsNullAndDoesNotReflectMalformedKeyName(t *testing.T) {
	b := fixture(t)
	nullConfig := []byte(strings.Replace(string(b), "names: true", "names: null", 1))
	badKey := []byte(strings.Replace(string(b), "  work:", "  CANARY_SENTINEL:", 1))
	for _, candidate := range [][]byte{nullConfig, badKey} {
		_, err := Parse(candidate)
		if err == nil {
			t.Fatal("invalid config accepted")
		}
		if strings.Contains(err.Error(), "CANARY_SENTINEL") {
			t.Fatalf("diagnostic reflected config key: %v", err)
		}
	}
}

func TestMeasuresPermitOnlySharedNumbersAndBoundedRequiredLabels(t *testing.T) {
	raw := string(fixture(t))
	for _, candidate := range []string{
		strings.Replace(raw, "issues: { type: integer, share: export }", "issues: { type: integer, share: local }", 1),
		strings.Replace(raw, "values: [ready, redo], share: export", "values: [ready, redo], share: export, optional: true", 1),
		strings.Replace(raw, "by: [decision]", "by: [decision, decision]", 1),
		strings.Replace(raw, "values: [ready, redo]", "values: []", 1),
		strings.Replace(raw, `unit: "1"`, `unit: 1`, 1),
	} {
		if _, err := Parse([]byte(candidate)); err == nil {
			t.Fatal("unsafe measurement declaration validated")
		}
	}
	c, err := Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	labels := []string{"decision", "flag_a", "flag_b", "flag_c", "flag_d", "flag_e", "flag_f", "flag_g"}
	for _, label := range labels[1:] {
		c.Shapes["claim"].Fields[label] = Field{Type: "boolean", Share: "export"}
	}
	m := c.Measures["sample.claims"]
	m.By = labels
	c.Measures["sample.claims"] = m
	if c.Validate() == nil {
		t.Fatal("more than 128 label combinations validated")
	}
}

func TestYamlScalarTypesAreNotCoercedAndUsageReferencesAreChecked(t *testing.T) {
	b := fixture(t)
	for _, candidate := range [][]byte{
		[]byte(strings.Replace(string(b), "version: 1", "version: \"1\"", 1)),
		[]byte(strings.Replace(string(b), "names: true", "names: \"true\"", 1)),
		append(fixture(t), []byte("\nhosts:\n  codex:\n    usage: {source: report, fields: {units: input_tokens}}\n")...),
	} {
		if _, err := Parse(candidate); err == nil {
			t.Fatal("type-coerced or invalid usage configuration accepted")
		}
	}
}

func TestRejectsUnsafeOrInvalidYaml(t *testing.T) {
	cases := []struct{ name, edit, code string }{
		{"unknown", "extra: true", "unknown_or_invalid"},
		{"duplicate", "version: 1", "duplicate_key"},
		{"alias", "alias: &x hi\ncopy: *x", "alias"},
		{"second document", "---\nversion: 1", "documents"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			b := fixture(t)
			if tc.name == "unknown" {
				b = append(b, []byte("\n"+tc.edit+"\n")...)
			} else if tc.name == "duplicate" {
				b = append([]byte("version: 1\n"), b...)
			} else if tc.name == "alias" {
				b = append([]byte(tc.edit+"\n"), b...)
			} else {
				b = append(b, []byte("\n---\nversion: 1\n")...)
			}
			_, err := Parse(b)
			if err == nil {
				t.Fatal("expected rejection")
			}
			var ve *ValidationError
			if !errors.As(err, &ve) || ve.Code != tc.code {
				t.Fatalf("error = %v", err)
			}
		})
	}
}

func TestRejectsProjectionTypeEnumAndUnknownFields(t *testing.T) {
	c, err := Parse(fixture(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range []map[string]any{
		{"decision": "unknown", "issues": int64(2)},
		{"decision": "ready", "issues": float64(2)},
		{"decision": "ready", "issues": int64(1), "surprise": true},
		{"decision": "ready"},
	} {
		if _, err := c.ProjectData("report", data); err == nil {
			t.Fatalf("accepted %#v", data)
		}
	}
}

func TestEndpointValidation(t *testing.T) {
	for _, raw := range []string{"http://127.0.0.1:4318/prefix", "http://[::1]:4318", "http://127.0.0.2:4318", "https://collector.example/base"} {
		if _, err := Endpoint(raw); err != nil {
			t.Errorf("reject %s: %v", raw, err)
		}
	}
	for _, raw := range []string{"http://localhost:4318", "http://example.com", "https://u:p@example.com", "https://example.com/?q=x", "https://example.com/#fragment", "ftp://127.0.0.1", "https://:443", "https://example.com/?", "https://example.com/#"} {
		if _, err := Endpoint(raw); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}

func TestEndpointErrorDoesNotReflectInput(t *testing.T) {
	raw := "https://secret.invalid/?" + strings.Repeat("x", 40)
	_, err := Endpoint(raw)
	if err == nil || strings.Contains(err.Error(), "secret.invalid") {
		t.Fatalf("unsafe error: %v", err)
	}
}

func TestStageDeclarationsValidateAndMatchExactSelectors(t *testing.T) {
	raw := append(fixture(t), []byte("\nstages:\n  review: {start: {agent: reviewer, tool: Test}}\n  explicit: {}\n")...)
	c, err := Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	if c.MatchStage("agent", "reviewer") != "review" || c.MatchStage("tool", "Test") != "review" || c.MatchStage("agent", "Reviewer") != "" {
		t.Fatal("stage matching was not exact")
	}
	for _, tail := range []string{
		`stages: {ok: {start: {agent: "", tool: Test}}}`, "stages: {bad-label: {}}", "stages: {ok: {start: {}}}", "stages: {ok: {start: {agent: '*'}}}",
		"stages: {one: {start: {tool: Test}}, two: {start: {tool: Test}}}",
		"stages: {one: {start: {tool: 3}}}", "stages: {one: {start: {tool: Test, extra: true}}}",
	} {
		if _, err := Parse(append(fixture(t), []byte("\n"+tail+"\n")...)); err == nil {
			t.Errorf("accepted %s", tail)
		}
	}
}

func TestFailureAndNativeIDOptIns(t *testing.T) {
	raw := string(fixture(t))
	c, err := Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	if c.Projection.Failures || c.Projection.NativeIDs || c.Projection.Usage {
		t.Fatal("opt-ins must default to off")
	}
	// The store generation hashes this form, so existing recipes must not change.
	b, _ := json.Marshal(c)
	if !strings.Contains(string(b), `"Projection":{"Names":true}`) {
		t.Fatalf("default projection changed the stored configuration: %s", b)
	}
	measure := func(spec string) string {
		return strings.Replace(raw, "names: true", "names: true\n  failures: true\n  native_ids: true", 1) + "  tool.failures: " + spec + "\n"
	}
	for _, ok := range []string{`{source: "@tool_failure", kind: counter, unit: "1"}`, `{source: "@tool_failure", kind: counter, unit: "1", by: [error.type]}`} {
		if c, err = Parse([]byte(measure(ok))); err != nil || !c.Projection.Failures || !c.Projection.NativeIDs {
			t.Fatalf("rejected %s: %v", ok, err)
		}
	}
	good := `{source: "@tool_failure", kind: counter, unit: "1", by: [error.type]}`
	for _, tc := range []struct{ name, recipe, code, path string }{
		{"unknown option", strings.Replace(raw, "names: true", "failure: true", 1), "unknown_or_invalid", "$.projection"},
		{"level", strings.Replace(raw, "names: true", "failures: full", 1), "unknown_or_invalid", "$.projection.failures"},
		{"quoted", strings.Replace(raw, "names: true", `native_ids: "true"`, 1), "unknown_or_invalid", "$.projection.native_ids"},
		{"not enabled", strings.Replace(measure(good), "failures: true", "failures: false", 1), "measure_field", "measures.tool.failures.source"},
		{"histogram", measure(`{source: "@tool_failure", kind: histogram, unit: "1", bounds: [1]}`), "measure_field", "measures.tool.failures"},
		{"field", measure(`{source: "@tool_failure", kind: counter, unit: "1", field: exit}`), "measure_field", "measures.tool.failures"},
		{"unit", measure(`{source: "@tool_failure", kind: counter, unit: ms}`), "measure_field", "measures.tool.failures"},
		{"program label", measure(`{source: "@tool_failure", kind: counter, unit: "1", by: [program]}`), "measure_dimension", "measures.tool.failures.by"},
		{"repeated label", measure(`{source: "@tool_failure", kind: counter, unit: "1", by: [error.type, error.type]}`), "measure_dimension", "measures.tool.failures.by"},
		{"label on a source", measure(`{source: report, kind: counter, unit: "1", by: [error.type]}`), "identifier", "measures.tool.failures.by"},
	} {
		_, err := Parse([]byte(tc.recipe))
		var got *ValidationError
		if !errors.As(err, &got) || got.Code != tc.code || got.Path != tc.path || got.Message == "" {
			t.Errorf("%s: %#v", tc.name, err)
		}
	}
}

func TestUsageProjection(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/nodrail.yaml")
	if err != nil {
		t.Fatal(err)
	}
	with := func(option, measures string) error {
		c, err := Parse([]byte(strings.Replace(string(raw), "names: true", option, 1) + measures))
		if err == nil && c.Projection.Usage != (option == "usage: true") {
			t.Errorf("%s was not applied", option)
		}
		return err
	}
	counter := "  Nodrail.usage.tokens: {source: report, kind: counter, unit: \"1\"}\n"
	if err := with("usage: true", ""); err != nil {
		t.Fatal(err)
	}
	if err := with("names: true", counter); err != nil {
		t.Fatalf("an existing recipe may use the name: %v", err)
	}
	for option, want := range map[string]string{"usage: all": "$.projection.usage", `usage: "true"`: "$.projection.usage", "tokens: true": "$.projection"} {
		var got *ValidationError
		if err := with(option, ""); !errors.As(err, &got) || got.Path != want {
			t.Errorf("%s: %v", option, err)
		}
	}
	if err := with("usage: true", counter); err == nil || !strings.Contains(err.Error(), "reserved by projection.usage") {
		t.Errorf("name collision: %v", err)
	}
}
