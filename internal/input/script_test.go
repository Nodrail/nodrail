package input

import (
	"strings"
	"testing"
	"time"

	"nodrail.local/observe/internal/config"
)

func TestStrictScriptBoundary(t *testing.T) {
	const base = `{"id":"ev","run":"work","attempt":"child","op":"start","at":"2026-01-01T00:00:00Z","actor":"tester"`
	const context = `"00-12345678901234567890123456789012-1234567890123456-01"`
	for _, tc := range []struct{ extra, code string }{
		{"", ""},
		{`,"parent":"child"`, "self_parent"},
		{`,"actor":"other"`, "duplicate_json_key"},
		{`,"traceparent":` + context, ""},
		{`,"traceparent":` + context + `,"parent":"other"`, "invalid_context"},
		{`,"private":"private_sentinel"`, "unexpected_field"},
		{`,"links":[{"relation":"repeats","target":"child"}]`, "invalid_link_target"},
	} {
		o, err := Script([]byte(base+tc.extra+"}"), &config.Config{Relationships: []string{"repeats"}}, time.Now())
		if tc.code == "" {
			if err != nil || o.Actor != "tester" || o.Op != "attempt.start" {
				t.Fatalf("valid start: %v", err)
			}
		} else if err != Error(tc.code) || o.Fingerprint != nil || o.Data != nil {
			t.Fatalf("want rejection %q without projected fields, got %v", tc.code, err)
		}
	}
}
func TestBoundedJSON(t *testing.T) {
	for _, tc := range []struct{ raw, code string }{
		{strings.Repeat("x", MaxLine+1), "line_too_large"},
		{string([]byte{0xff}), "invalid_utf8"},
		{strings.Repeat("[", 17) + strings.Repeat("]", 17), "json_depth"},
		{`{} {}`, "invalid_json"},
		{`{"object":{"x":1,"x":2}}`, "duplicate_json_key"},
	} {
		if _, err := Script([]byte(tc.raw), &config.Config{}, time.Now()); err != Error(tc.code) {
			t.Fatalf("want %s, got %v", tc.code, err)
		}
	}
}
