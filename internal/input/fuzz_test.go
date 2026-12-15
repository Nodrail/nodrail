package input

import (
	"testing"
	"time"

	"nodrail.local/observe/internal/config"
)

// Rejected input must never return a partially projected observation.
func FuzzScript(f *testing.F) {
	f.Add([]byte(`{"op":"start","at":"2026-01-01T00:00:00Z","id":"a","run":"r","actor":"worker","attempt":"x"}`))
	f.Add([]byte(`{"op":"end","op":"start"}`))
	f.Add([]byte{0xff})
	cfg := &config.Config{}
	now := time.Unix(1, 0)
	f.Fuzz(func(t *testing.T, b []byte) {
		if len(b) > MaxLine+1 {
			return
		}
		got, err := Script(b, cfg, now)
		if err != nil {
			if got.ID != "" || got.Fingerprint != nil || got.Data != nil {
				t.Fatal("partial rejected record")
			}
			return
		}
		if got.ID == "" || got.Run == "" || got.Attempt == "" || len(got.Fingerprint) == 0 {
			t.Fatal("missing identity")
		}
		again, err := Script(got.Fingerprint, cfg, now)
		if err != nil || again.ID != got.ID || again.Op != got.Op {
			t.Fatal("normalized input changed identity")
		}
	})
}
