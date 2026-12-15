package engine

import (
	"bytes"
	"testing"
	"time"
)

func TestMeasurementHealthSeparatesZeroFromMissing(t *testing.T) {
	store, _ := testStore(t)
	err := store.transaction(true, func(d *state, now time.Time) (bool, error) {
		for _, data := range []map[string]any{{}, {"units": int64(-1)}, {"units": int64(0)}} {
			points := store.measure(d, now, "effort_reading", data, nil)
			if data["units"] == int64(0) {
				if len(points) != 1 || points[0].Value != 0 {
					t.Errorf("lost real zero: %v", points)
				}
			} else if len(points) != 0 {
				t.Errorf("manufactured sample: %v", points)
			}
		}
		return true, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	summary, err := store.ExportHealth()
	if err != nil {
		t.Fatal(err)
	}
	queue := pending(t, store)
	if len(queue) != 1 {
		t.Fatal("expected one health snapshot")
	}
	for _, key := range []string{"missing_sample", "invalid_sample"} {
		if summary.Counters[key] != 1 || !bytes.Contains(queue[0].Payload, []byte(key)) {
			t.Errorf("missing health count %s", key)
		}
	}
}
