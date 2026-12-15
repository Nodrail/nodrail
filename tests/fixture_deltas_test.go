package tests

import (
	"testing"

	metrics "go.opentelemetry.io/proto/otlp/metrics/v1"
)

// Check the wire contract independently of the fixture's aggregate totals.
// Cumulative points or unexpected labels can look correct in a single batch.
func (r *scriptReceiver) assertFixtureDeltas(t *testing.T, name string) {
	t.Helper()
	const delta = metrics.AggregationTemporality_AGGREGATION_TEMPORALITY_DELTA
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, batch := range r.metrics {
		for _, resource := range batch.ResourceMetrics {
			for _, scope := range resource.ScopeMetrics {
				for _, m := range scope.Metrics {
					if s := m.GetSum(); s != nil {
						if !s.IsMonotonic || s.AggregationTemporality != delta {
							t.Fatalf("%s: expected monotonic delta sum for %s", name, m.Name)
						}
						for _, p := range s.DataPoints {
							if m.Name == "sample.claims" {
								if len(p.Attributes) != 1 || p.Attributes[0].Key != "decision" {
									t.Fatal("expected only the declared decision dimension")
								}
							} else if len(p.Attributes) != 0 {
								t.Fatalf("unexpected dimensions on %s", m.Name)
							}
						}
						continue
					}
					h := m.GetHistogram()
					if h == nil || h.AggregationTemporality != delta {
						t.Fatalf("%s: expected delta histogram for %s", name, m.Name)
					}
					for _, p := range h.DataPoints {
						if m.Name == "warehouse.mass" {
							if len(p.Attributes) != 1 || p.Attributes[0].Key != "seal" || p.Attributes[0].Value.GetStringValue() != "intact" {
								t.Fatal("expected only the declared seal dimension with value intact")
							}
						} else if len(p.Attributes) != 0 {
							t.Fatalf("unexpected dimensions on %s", m.Name)
						}
					}
				}
			}
		}
	}
}
