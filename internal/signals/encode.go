package signals

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	cl "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	cm "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	ct "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	common "go.opentelemetry.io/proto/otlp/common/v1"
	otellogs "go.opentelemetry.io/proto/otlp/logs/v1"
	metrics "go.opentelemetry.io/proto/otlp/metrics/v1"
	resource "go.opentelemetry.io/proto/otlp/resource/v1"
	trace "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
	"nodrail.local/observe/internal/model"
)

const ScopeName = "nodrail.observe"
const SchemaVersion = "1"

func Encode(res model.Resource, logs []model.Log, span *model.Span, points []model.Point) ([]model.Batch, error) {
	resource := makeResource(res)
	var out []model.Batch
	if len(logs) > 0 {
		b, err := proto.Marshal(&cl.ExportLogsServiceRequest{ResourceLogs: []*otellogs.ResourceLogs{{Resource: resource, ScopeLogs: []*otellogs.ScopeLogs{{Scope: scope(), LogRecords: encodeLogs(logs)}}}}})
		if err != nil {
			return nil, err
		}
		out = append(out, model.Batch{Signal: "logs", Payload: b})
	}
	if span != nil {
		s, err := encodeSpan(*span)
		if err != nil {
			return nil, err
		}
		b, err := proto.Marshal(&ct.ExportTraceServiceRequest{ResourceSpans: []*trace.ResourceSpans{{Resource: resource, ScopeSpans: []*trace.ScopeSpans{{Scope: scope(), Spans: []*trace.Span{s}}}}}})
		if err != nil {
			return nil, err
		}
		out = append(out, model.Batch{Signal: "traces", Payload: b})
	}
	if len(points) > 0 {
		ms, err := encodeMetrics(points)
		if err != nil {
			return nil, err
		}
		b, err := proto.Marshal(&cm.ExportMetricsServiceRequest{ResourceMetrics: []*metrics.ResourceMetrics{{Resource: resource, ScopeMetrics: []*metrics.ScopeMetrics{{Scope: scope(), Metrics: ms}}}}})
		if err != nil {
			return nil, err
		}
		out = append(out, model.Batch{Signal: "metrics", Payload: b})
	}
	return out, nil
}

func makeResource(r model.Resource) *resource.Resource {
	return &resource.Resource{Attributes: attrs(map[string]any{"service.name": "nodrail", "service.instance.id": r.Instance, "service.version": r.Version, "nodrail.project": r.Project, "nodrail.schema": int64(1)})}
}
func scope() *common.InstrumentationScope {
	return &common.InstrumentationScope{Name: ScopeName, Version: SchemaVersion}
}

func encodeLogs(in []model.Log) []*otellogs.LogRecord {
	out := make([]*otellogs.LogRecord, 0, len(in))
	for _, v := range in {
		var body *common.AnyValue
		var ok bool
		if len(v.Data) > 0 {
			body, ok = anyValue(v.Data)
		}
		if !ok {
			body = nil
		}
		out = append(out, &otellogs.LogRecord{TimeUnixNano: uint64(nanos(v.At)), ObservedTimeUnixNano: uint64(nanos(v.Observed)), SeverityNumber: otellogs.SeverityNumber_SEVERITY_NUMBER_UNSPECIFIED, EventName: "nodrail." + safeOp(v.Op), TraceId: hexID(v.Trace, 16), SpanId: hexID(v.Span, 8), Flags: uint32(v.Flags), Attributes: attrs(v.Attributes), Body: body})
	}
	return out
}
func encodeSpan(v model.Span) (*trace.Span, error) {
	if v.Kind != "session" && v.Kind != "attempt" && v.Kind != "tool" {
		return nil, fmt.Errorf("invalid span kind")
	}
	name := "nodrail." + v.Kind
	status := &trace.Status{Code: trace.Status_STATUS_CODE_UNSET}
	if v.Failure {
		status.Code = trace.Status_STATUS_CODE_ERROR
	}
	links := make([]*trace.Span_Link, 0, len(v.Links))
	for _, l := range v.Links {
		tid := hexID(l.Trace, 16)
		sid := hexID(l.Span, 8)
		if len(tid) != 16 || len(sid) != 8 {
			continue
		}
		links = append(links, &trace.Span_Link{TraceId: tid, SpanId: sid, TraceState: "", Flags: uint32(l.Flags), Attributes: attrs(map[string]any{"nodrail.relation": l.Relation})})
	}
	return &trace.Span{TraceId: hexID(v.Trace, 16), SpanId: hexID(v.ID, 8), ParentSpanId: hexID(v.Parent, 8), Flags: uint32(v.Flags), Name: name, Kind: trace.Span_SPAN_KIND_INTERNAL, StartTimeUnixNano: uint64(nanos(v.Start)), EndTimeUnixNano: uint64(nanos(v.End)), Attributes: attrs(v.Attributes), Status: status, Links: links}, nil
}
func encodeMetrics(in []model.Point) ([]*metrics.Metric, error) {
	points := append([]model.Point(nil), in...)
	sort.Slice(points, func(i, j int) bool { return points[i].Name < points[j].Name })
	out := make([]*metrics.Metric, 0, len(points))
	for _, p := range points {
		if strings.TrimSpace(p.Name) == "" || !finite(p.Value) {
			return nil, fmt.Errorf("invalid metric point")
		}
		dp := &metrics.NumberDataPoint{StartTimeUnixNano: uint64(nanos(p.Start)), TimeUnixNano: uint64(nanos(p.End)), Attributes: attrs(p.Labels), Value: &metrics.NumberDataPoint_AsDouble{AsDouble: p.Value}}
		switch p.Kind {
		case "counter":
			// Points of one instrument belong to one metric.
			if n := len(out); n > 0 && out[n-1].Name == p.Name && out[n-1].GetSum() != nil {
				sum := out[n-1].GetSum()
				sum.DataPoints = append(sum.DataPoints, dp)
				continue
			}
			out = append(out, &metrics.Metric{Name: p.Name, Unit: p.Unit, Data: &metrics.Metric_Sum{Sum: &metrics.Sum{AggregationTemporality: metrics.AggregationTemporality_AGGREGATION_TEMPORALITY_DELTA, IsMonotonic: true, DataPoints: []*metrics.NumberDataPoint{dp}}}})
		case "histogram":
			bounds := append([]float64(nil), p.Bounds...)
			if len(bounds) == 0 || len(bounds) > 32 {
				return nil, fmt.Errorf("invalid histogram bounds")
			}
			for i, b := range bounds {
				if !finite(b) || (i > 0 && b <= bounds[i-1]) {
					return nil, fmt.Errorf("invalid histogram bounds")
				}
			}
			counts := make([]uint64, len(bounds)+1)
			for i, b := range bounds {
				if p.Value <= b {
					counts[i] = 1
					break
				}
				if i == len(bounds)-1 {
					counts[len(bounds)] = 1
				}
			}
			dpval := &metrics.HistogramDataPoint{StartTimeUnixNano: uint64(nanos(p.Start)), TimeUnixNano: uint64(nanos(p.End)), Attributes: attrs(p.Labels), Count: 1, Sum: proto.Float64(p.Value), BucketCounts: counts, ExplicitBounds: bounds}
			out = append(out, &metrics.Metric{Name: p.Name, Unit: p.Unit, Data: &metrics.Metric_Histogram{Histogram: &metrics.Histogram{AggregationTemporality: metrics.AggregationTemporality_AGGREGATION_TEMPORALITY_DELTA, DataPoints: []*metrics.HistogramDataPoint{dpval}}}})
		default:
			return nil, fmt.Errorf("invalid metric kind")
		}
	}
	return out, nil
}

func attrs(m map[string]any) []*common.KeyValue {
	if len(m) == 0 {
		return nil
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]*common.KeyValue, 0, len(keys))
	for _, k := range keys {
		v, ok := anyValue(m[k])
		if ok {
			out = append(out, &common.KeyValue{Key: k, Value: v})
		}
	}
	return out
}
func anyValue(v any) (*common.AnyValue, bool) {
	switch x := v.(type) {
	case map[string]any:
		return &common.AnyValue{Value: &common.AnyValue_KvlistValue{KvlistValue: &common.KeyValueList{Values: attrs(x)}}}, true
	case string:
		return &common.AnyValue{Value: &common.AnyValue_StringValue{StringValue: x}}, true
	case bool:
		return &common.AnyValue{Value: &common.AnyValue_BoolValue{BoolValue: x}}, true
	case int:
		return intValue(int64(x)), true
	case int8:
		return intValue(int64(x)), true
	case int16:
		return intValue(int64(x)), true
	case int32:
		return intValue(int64(x)), true
	case int64:
		return intValue(x), true
	case uint:
		if uint64(x) <= math.MaxInt64 {
			return intValue(int64(x)), true
		}
	case uint64:
		if x <= math.MaxInt64 {
			return intValue(int64(x)), true
		}
	case float32:
		return floatValue(float64(x))
	case float64:
		return floatValue(x)
	case []string:
		a := make([]*common.AnyValue, 0, len(x))
		for _, s := range x {
			a = append(a, &common.AnyValue{Value: &common.AnyValue_StringValue{StringValue: s}})
		}
		return &common.AnyValue{Value: &common.AnyValue_ArrayValue{ArrayValue: &common.ArrayValue{Values: a}}}, true
	case []any:
		a := make([]*common.AnyValue, 0, len(x))
		for _, e := range x {
			v, ok := anyValue(e)
			if !ok {
				return nil, false
			}
			a = append(a, v)
		}
		return &common.AnyValue{Value: &common.AnyValue_ArrayValue{ArrayValue: &common.ArrayValue{Values: a}}}, true
	}
	return nil, false
}
func intValue(n int64) *common.AnyValue {
	return &common.AnyValue{Value: &common.AnyValue_IntValue{IntValue: n}}
}
func floatValue(n float64) (*common.AnyValue, bool) {
	if !finite(n) {
		return nil, false
	}
	return &common.AnyValue{Value: &common.AnyValue_DoubleValue{DoubleValue: n}}, true
}
func finite(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }
func nanos(t time.Time) uint64 {
	if t.IsZero() || t.Unix() < 0 {
		return 0
	}
	return uint64(t.Unix())*uint64(time.Second) + uint64(t.Nanosecond())
}
func safeOp(s string) string {
	if s == "" {
		return "record"
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '.' || r == '_') {
			return "record"
		}
	}
	return s
}
func hexID(s string, n int) []byte {
	if len(s) != n*2 {
		return nil
	}
	b := make([]byte, n)
	for i := 0; i < n; i++ {
		var x byte
		for _, r := range []byte(s[i*2 : i*2+2]) {
			x <<= 4
			switch {
			case r >= '0' && r <= '9':
				x += r - '0'
			case r >= 'a' && r <= 'f':
				x += r - 'a' + 10
			case r >= 'A' && r <= 'F':
				x += r - 'A' + 10
			default:
				return nil
			}
		}
		b[i] = x
	}
	return b
}
