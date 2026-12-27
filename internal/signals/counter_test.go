package signals

import (
	"testing"
	"time"

	"nodrail.local/observe/internal/model"
)

// Points of one counter share a metric. Different counters stay apart.
func TestCounterPointsAreGroupedByName(t *testing.T) {
	point := func(name string) model.Point {
		return model.Point{Name: name, Unit: "1", Kind: "counter", Start: time.Unix(1, 0), End: time.Unix(2, 0), Value: 1}
	}
	got, err := encodeMetrics([]model.Point{point("a"), point("b"), point("b")})
	if err != nil || len(got) != 2 || got[0].Name != "a" || len(got[0].GetSum().DataPoints) != 1 || got[1].Name != "b" || len(got[1].GetSum().DataPoints) != 2 {
		t.Fatalf("metrics = %v, %v", got, err)
	}
}
