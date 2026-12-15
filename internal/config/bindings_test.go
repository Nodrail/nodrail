package config

import (
	"errors"
	"strings"
	"testing"
)

func TestRequireInputAndSeparateDestination(t *testing.T) {
	const base = "version: 1\nproject: example\nexporter: {protocol: otlp-http-protobuf, endpoint_env: DESTINATION}\n"
	for _, tc := range []struct{ name, body, code string }{
		{"key without input", "keys: {work: {env: WORK_REF}}", "empty"},
		{"destination in exported key", "hosts: {codex: {}}\nkeys: {work: {env: DESTINATION, share: export}}", "environment_name"},
		{"destination in local key", "hosts: {codex: {}}\nkeys: {work: {env: DESTINATION}}", "environment_name"},
		{"destination in revision", "hosts: {codex: {}}\nrevision_env: DESTINATION", "environment_name"},
		{"separate settings", "hosts: {codex: {}}\nkeys: {work: {env: WORK_REF, share: export}}", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Parse([]byte(base + tc.body + "\n"))
			if tc.code == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			var ve *ValidationError
			if !errors.As(err, &ve) || ve.Code != tc.code || strings.Contains(err.Error(), "DESTINATION") {
				t.Fatalf("want safe %s diagnostic, got %v", tc.code, err)
			}
		})
	}
}
