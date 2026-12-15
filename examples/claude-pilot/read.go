// Read captured OTLP log or metric envelopes for the local Claude pilot.
package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"

	logs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	metrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	common "go.opentelemetry.io/proto/otlp/common/v1"
	points "go.opentelemetry.io/proto/otlp/metrics/v1"
	"google.golang.org/protobuf/proto"
)

func scalar(v *common.AnyValue) string {
	switch x := v.GetValue().(type) {
	case *common.AnyValue_IntValue:
		return strconv.FormatInt(x.IntValue, 10)
	case *common.AnyValue_DoubleValue:
		return strconv.FormatFloat(x.DoubleValue, 'g', -1, 64)
	case *common.AnyValue_BoolValue:
		return strconv.FormatBool(x.BoolValue)
	default:
		return v.GetStringValue()
	}
}

func metricRows(enc *json.Encoder, b []byte) error {
	var req metrics.ExportMetricsServiceRequest
	if err := proto.Unmarshal(b, &req); err != nil {
		return err
	}
	for _, resource := range req.ResourceMetrics {
		for _, scope := range resource.ScopeMetrics {
			for _, m := range scope.Metrics {
				for _, p := range m.GetSum().GetDataPoints() {
					dims := map[string]string{}
					for _, a := range p.Attributes {
						dims[a.Key] = scalar(a.Value)
					}
					var value any = p.GetAsDouble()
					if _, ok := p.Value.(*points.NumberDataPoint_AsInt); ok {
						value = p.GetAsInt()
					}
					if err := enc.Encode(map[string]any{"name": m.Name, "value": value, "by": dims,
						"delta": m.GetSum().AggregationTemporality == points.AggregationTemporality_AGGREGATION_TEMPORALITY_DELTA}); err != nil {
						return err
					}
				}
				for _, p := range m.GetHistogram().GetDataPoints() {
					if err := enc.Encode(map[string]any{"name": m.Name, "count": p.Count, "sum": p.GetSum(),
						"delta": m.GetHistogram().AggregationTemporality == points.AggregationTemporality_AGGREGATION_TEMPORALITY_DELTA}); err != nil {
						return err
					}
				}
			}
		}
	}
	return nil
}

func main() {
	dec, enc := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var b []byte
		if err := dec.Decode(&b); err == io.EOF {
			return
		} else if err != nil {
			fmt.Fprintln(os.Stderr, "Incomplete capture")
			os.Exit(1)
		}
		if len(os.Args) == 2 && os.Args[1] == "metrics" {
			if metricRows(enc, b) != nil {
				fmt.Fprintln(os.Stderr, "Cannot decode metric capture")
				os.Exit(1)
			}
			continue
		}
		var req logs.ExportLogsServiceRequest
		if proto.Unmarshal(b, &req) != nil {
			fmt.Fprintln(os.Stderr, "Invalid OTLP log")
			os.Exit(1)
		}
		for _, r := range req.ResourceLogs {
			version := ""
			for _, a := range r.GetResource().GetAttributes() {
				if a.Key == "service.version" {
					version = a.Value.GetStringValue()
				}
			}
			for _, s := range r.ScopeLogs {
				for _, l := range s.LogRecords {
					out := map[string]string{"op": l.EventName, "span": hex.EncodeToString(l.SpanId), "time": fmt.Sprint(l.TimeUnixNano)}
					for _, a := range l.Attributes {
						out[a.Key] = a.Value.GetStringValue()
					}
					if version != "" {
						out["service.version"] = version
					}
					for _, a := range l.GetBody().GetKvlistValue().GetValues() {
						out["field."+a.Key] = scalar(a.Value)
					}
					if enc.Encode(out) != nil {
						os.Exit(1)
					}
				}
			}
		}
	}
}
