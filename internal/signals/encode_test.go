package signals

import (
	"math"
	"testing"
	"time"

	cl "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	cm "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	ct "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/protobuf/proto"
	"nodrail.local/observe/internal/model"
)

func TestEncodeProducesIndependentSignalsAndTypedValues(t *testing.T) {
	instant := time.Unix(100, 25)
	res := model.Resource{Project: "sample", Instance: "install", Version: "1.2"}
	logs := []model.Log{{Op: "record", At: instant, Observed: instant.Add(time.Second), Trace: "00112233445566778899aabbccddeeff", Span: "0011223344556677", Attributes: map[string]any{"nodrail.run": "opaque"}, Data: map[string]any{"s": "v", "i": int64(-2), "f": 1.25, "b": true}}}
	span := &model.Span{Kind: "attempt", Trace: logs[0].Trace, ID: logs[0].Span, Start: instant, End: instant.Add(time.Second), Attributes: map[string]any{"duration_ms": int64(100)}}
	points := []model.Point{{Name: "sample.count", Unit: "1", Kind: "counter", Start: instant, End: instant.Add(time.Second), Value: 0}, {Name: "sample.size", Unit: "By", Kind: "histogram", Start: instant, End: instant.Add(time.Second), Value: 5, Bounds: []float64{1, 5, 10}}}
	batches, err := Encode(res, logs, span, points)
	if err != nil {
		t.Fatal(err)
	}
	if len(batches) != 3 || batches[0].Signal != "logs" || batches[1].Signal != "traces" || batches[2].Signal != "metrics" {
		t.Fatalf("unexpected batches: %#v", batches)
	}
	lr := new(cl.ExportLogsServiceRequest)
	if err := proto.Unmarshal(batches[0].Payload, lr); err != nil {
		t.Fatal(err)
	}
	log := lr.ResourceLogs[0].ScopeLogs[0].LogRecords[0]
	if log.EventName != "nodrail.record" || log.TimeUnixNano != uint64(instant.UnixNano()) || log.ObservedTimeUnixNano != uint64(instant.Add(time.Second).UnixNano()) {
		t.Fatalf("bad log metadata: %v", log)
	}
	values := log.Body.GetKvlistValue().Values
	if values[3].Value.GetStringValue() != "v" || values[0].Value.GetBoolValue() != true || values[1].Value.GetDoubleValue() != 1.25 || values[2].Value.GetIntValue() != -2 {
		t.Fatal("log body did not preserve typed values")
	}
	if lr.ResourceLogs[0].Resource.Attributes[0].Key == "" {
		t.Fatal("missing resource attributes")
	}
	tr := new(ct.ExportTraceServiceRequest)
	if err := proto.Unmarshal(batches[1].Payload, tr); err != nil {
		t.Fatal(err)
	}
	if got := tr.ResourceSpans[0].ScopeSpans[0].Spans[0]; got.Name != "nodrail.attempt" || got.Status.Code != 0 {
		t.Fatalf("unexpected span: %v", got)
	}
	mr := new(cm.ExportMetricsServiceRequest)
	if err := proto.Unmarshal(batches[2].Payload, mr); err != nil {
		t.Fatal(err)
	}
	ms := mr.ResourceMetrics[0].ScopeMetrics[0].Metrics
	if ms[0].GetSum().DataPoints[0].GetAsDouble() != 0 {
		t.Fatal("zero counter sample lost")
	}
	h := ms[1].GetHistogram().DataPoints[0]
	if h.Count != 1 || h.Sum == nil || *h.Sum != 5 || len(h.BucketCounts) != 4 || h.BucketCounts[1] != 1 {
		t.Fatalf("bad histogram: %v", h)
	}
}

func TestEncodeRejectsInvalidMetricSamples(t *testing.T) {
	for _, p := range []model.Point{{Name: "x", Kind: "counter", Value: math.Inf(1)}, {Name: "x", Kind: "histogram", Value: 1, Bounds: []float64{2, 2}}} {
		if _, err := Encode(model.Resource{}, nil, nil, []model.Point{p}); err == nil {
			t.Fatalf("accepted invalid point: %#v", p)
		}
	}
}
