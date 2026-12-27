package engine

import (
	"context"
	"fmt"
	"maps"
	"strings"
	"testing"
	"time"

	collectorlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collectormetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collectortrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/protobuf/proto"

	"nodrail.local/observe/internal/model"
)

type usageRun struct {
	t     *testing.T
	store *Store
	clock *time.Time
}

func newUsageRun(t *testing.T) usageRun {
	store, clock := testStore(t)
	store.cfg.Projection.Usage = true
	return usageRun{t, store, clock}
}

func (r usageRun) at(second int) time.Time {
	return time.Date(2026, 1, 1, 0, 0, second, 0, time.UTC)
}

func (r usageRun) send(second int, op, attempt string, edit func(*model.Observation)) Ack {
	r.t.Helper()
	*r.clock = r.at(second)
	o := model.Observation{Adapter: "claude-code", Run: "s1", Op: op, Attempt: attempt, Provenance: "host", At: r.at(second), Observed: r.at(second)}
	if edit != nil {
		edit(&o)
	}
	ack, err := r.store.Admit(o)
	if err != nil || ack.Status != "accepted" {
		r.t.Fatalf("%s: %+v %v", op, ack, err)
	}
	return ack
}

// requests makes one request per second given, each with 1, 2, 3 and 4 tokens.
func (r usageRun) requests(seconds ...int) *model.Usage {
	u := &model.Usage{}
	for _, second := range seconds {
		u.Requests = append(u.Requests, model.UsageRequest{At: r.at(second), Model: "claude-sample-1", Input: 1, Output: 2, CacheRead: 3, CacheWrite: 4})
	}
	return u
}

func (r usageRun) end(second int, op, attempt string, u *model.Usage) {
	r.t.Helper()
	r.send(second, op, attempt, func(o *model.Observation) { o.Usage = u })
}

// spans returns the attributes of each finished span, oldest first.
func (r usageRun) spans() (found []map[string]any) {
	r.t.Helper()
	for _, item := range pending(r.t, r.store) {
		if item.Signal != "traces" {
			continue
		}
		var req collectortrace.ExportTraceServiceRequest
		if err := proto.Unmarshal(item.Payload, &req); err != nil {
			r.t.Fatal(err)
		}
		attrs := map[string]any{}
		for _, a := range req.ResourceSpans[0].ScopeSpans[0].Spans[0].Attributes {
			if s := a.Value.GetStringValue(); s != "" {
				attrs[a.Key] = s
			} else {
				attrs[a.Key] = a.Value.GetIntValue()
			}
		}
		found = append(found, attrs)
	}
	return found
}

// log returns the attributes of the only record of one event.
func (r usageRun) log(event string) map[string]any {
	r.t.Helper()
	for _, item := range pending(r.t, r.store) {
		var req collectorlogs.ExportLogsServiceRequest
		if item.Signal != "logs" || proto.Unmarshal(item.Payload, &req) != nil {
			continue
		}
		for _, l := range req.ResourceLogs[0].ScopeLogs[0].LogRecords {
			if l.EventName == event {
				attrs := map[string]any{}
				for _, a := range l.Attributes {
					attrs[a.Key] = a.Value.GetStringValue()
				}
				return attrs
			}
		}
	}
	r.t.Fatalf("no %s log", event)
	return nil
}

func (r usageRun) metric() map[string]float64 {
	r.t.Helper()
	total := map[string]float64{}
	for _, item := range pending(r.t, r.store) {
		if item.Signal != "metrics" {
			continue
		}
		var req collectormetrics.ExportMetricsServiceRequest
		if err := proto.Unmarshal(item.Payload, &req); err != nil {
			r.t.Fatal(err)
		}
		seen := 0
		for _, m := range req.ResourceMetrics[0].ScopeMetrics[0].Metrics {
			if m.Name != "nodrail.usage.tokens" {
				continue
			}
			if seen++; seen > 1 || m.Unit != "{token}" {
				r.t.Fatalf("one metric per request: %v", m)
			}
			for _, p := range m.GetSum().DataPoints {
				labels := map[string]string{}
				for _, a := range p.Attributes {
					labels[a.Key] = a.Value.GetStringValue()
				}
				total[labels["nodrail.usage.type"]+"/"+labels["gen_ai.response.model"]+"/"+labels["nodrail.stage"]] += p.GetAsDouble()
			}
		}
	}
	return total
}

func (r usageRun) want(span map[string]any, status string, count int64) {
	r.t.Helper()
	got := []any{span["nodrail.usage.status"], span["gen_ai.usage.input_tokens"], span["gen_ai.usage.output_tokens"], span["gen_ai.usage.cache_read.input_tokens"], span["gen_ai.usage.cache_write.input_tokens"]}
	want := []any{status, 8 * count, 2 * count, 3 * count, 4 * count}
	if count == 0 {
		want = []any{status, nil, nil, nil, nil}
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		r.t.Errorf("usage = %v, want %v", got, want)
	}
}

func TestUsageOfSessionAndAttempts(t *testing.T) {
	r := newUsageRun(t)
	r.send(10, "session.start", "", nil)
	stage := func(o *model.Observation) { o.Stage = "check" }
	r.send(20, "attempt.start", "a1", stage)
	r.end(30, "attempt.end", "a1", r.requests(21, 22))
	r.send(40, "attempt.start", "a2", nil)
	r.end(50, "attempt.end", "a2", &model.Usage{})
	r.send(51, "attempt.start", "a3", nil)
	partial := r.requests(52, 53)
	partial.Requests[1].Partial = true
	r.end(54, "attempt.end", "a3", partial)
	r.send(55, "attempt.start", "a4", nil)
	open := r.requests(56)
	open.Partial = true
	r.end(57, "attempt.end", "a4", open)
	r.end(60, "session.end", "", r.requests(5, 11, 12, 13))
	r.end(61, "session.end", "", r.requests(11, 12, 13))
	spans := r.spans()
	if len(spans) != 5 {
		t.Fatalf("got %d spans", len(spans))
	}
	r.want(spans[0], "complete", 2)
	r.want(spans[1], "unavailable", 0)
	r.want(spans[2], "partial", 2)
	r.want(spans[3], "partial", 1)
	r.want(spans[4], "complete", 3) // The request at 5 belongs to earlier work.
	if spans[0]["gen_ai.response.model"] != "claude-sample-1" || spans[0]["nodrail.usage.models"] != nil {
		t.Errorf("model: %v", spans[0])
	}
	want := map[string]float64{}
	for kind, n := range map[string]float64{"uncached_input": 1, "output": 2, "cache_read": 3, "cache_write": 4} {
		want[kind+"/claude-sample-1/check"] = 2 * n
		want[kind+"/claude-sample-1/"] = 3 * n
	}
	if got := r.metric(); !maps.Equal(got, want) {
		t.Errorf("metric = %v, want %v", got, want)
	}
	summary, err := r.store.Status()
	if err != nil || summary.Counters["usage_unavailable"] != 1 {
		t.Errorf("usage_unavailable: %+v %v", summary.Counters, err)
	}
}

func TestUsageMissingInThePeriod(t *testing.T) {
	for _, tc := range []struct {
		name     string
		missing  int
		requests []int
		status   string
		count    int64
	}{
		{"before the start", 9, []int{12}, "complete", 1},
		{"at the start", 10, []int{12}, "partial", 1},
		{"after the start", 13, []int{12}, "partial", 1},
		{"nothing else", 13, nil, "unavailable", 0},
		{"request at the start", 9, []int{10}, "complete", 1},
	} {
		r := newUsageRun(t)
		r.send(10, "session.start", "", nil)
		u := r.requests(tc.requests...)
		u.Requests = append(u.Requests, model.UsageRequest{At: r.at(tc.missing), Partial: true})
		r.end(20, "session.end", "", u)
		span := r.spans()[0]
		t.Log(tc.name)
		r.want(span, tc.status, tc.count)
		if tc.count > 0 && span["gen_ai.response.model"] != "claude-sample-1" {
			t.Errorf("%s: %v", tc.name, span)
		}
		if got := len(r.metric()); (got > 0) != (tc.status == "complete") {
			t.Errorf("%s: %d metric points", tc.name, got)
		}
	}
}

func TestUsageWithReceipt(t *testing.T) {
	for status, series := range map[string]int{"complete": 4, "partial": 0} {
		r := newUsageRun(t)
		r.send(10, "attempt.start", "a1", nil)
		r.send(20, "attempt.end", "a1", func(o *model.Observation) {
			o.Usage = r.requests(12)
			o.Usage.Partial = status == "partial"
			o.Extra = &model.Observation{Source: "report", Class: "receipt", Data: map[string]any{"decision": "ready", "issues": int64(2)}}
		})
		r.want(r.spans()[0], status, 1)
		if got := r.log("nodrail.attempt.end")["nodrail.usage.status"]; got != status {
			t.Errorf("end log: %v, want %s", got, status)
		}
		receipt := r.log("nodrail.record")
		if receipt["nodrail.source"] != "report" {
			t.Errorf("no receipt: %v", receipt)
		}
		for key := range receipt {
			if strings.HasPrefix(key, "gen_ai.") || strings.HasPrefix(key, "nodrail.usage.") {
				t.Errorf("%s: the receipt repeats %s", status, key)
			}
		}
		got := r.metric()
		if len(got) != series || series > 0 && got["output/claude-sample-1/"] != 2 {
			t.Errorf("%s: metric = %v", status, got)
		}
	}
}

func TestUsageOfTruncatedFile(t *testing.T) {
	for since, status := range map[int]string{9: "complete", 10: "complete", 11: "partial"} {
		r := newUsageRun(t)
		r.send(10, "session.start", "", nil)
		u := r.requests(12)
		u.Since = r.at(since)
		r.end(20, "session.end", "", u)
		r.want(r.spans()[0], status, 1)
	}
}

func TestUsageAcrossRepeatedStarts(t *testing.T) {
	parent := func(span string) func(*model.Observation) {
		return func(o *model.Observation) {
			o.Traceparent = "00-0123456789abcdef0123456789abcdef-" + span + "-01"
		}
	}
	// Compacted twice: the only end carries everything since the first start.
	r := newUsageRun(t)
	r.send(10, "session.start", "", nil)
	r.send(20, "session.start", "", nil)
	r.send(30, "session.start", "", nil)
	r.end(40, "session.end", "", r.requests(5, 11, 21, 31))
	r.want(r.spans()[0], "complete", 3)
	// Resumed after an end: nothing is counted twice.
	r.send(50, "session.start", "", nil)
	r.end(60, "session.end", "", r.requests(5, 11, 21, 31, 51))
	r.want(r.spans()[1], "complete", 1)
	// Another launcher does not inherit unreported work.
	r = newUsageRun(t)
	r.send(10, "session.start", "", parent("1111111111111111"))
	r.send(20, "session.start", "", parent("2222222222222222"))
	r.end(30, "session.end", "", r.requests(11, 21))
	r.want(r.spans()[0], "complete", 1)
}

func TestUsageOfLaunchedSession(t *testing.T) {
	launch := func(r usageRun, close bool) map[string]any {
		started := r.send(5, "attempt.start", "job", func(o *model.Observation) { o.Adapter, o.Run, o.Stage = "script", "r1", "check" })
		for i := range 8 {
			// Other open stages are never mistaken for the launcher.
			r.send(5, "attempt.start", fmt.Sprint("other", i), func(o *model.Observation) { o.Adapter, o.Run, o.Stage = "script", fmt.Sprint("other", i), "other" })
		}
		if close {
			r.send(6, "attempt.end", "job", func(o *model.Observation) { o.Adapter, o.Run = "script", "r1" })
		}
		join := func(o *model.Observation) { o.Traceparent = started.Traceparent }
		r.send(10, "session.start", "", join)
		if !close {
			// The launcher may finish before a compacted session does.
			r.send(12, "attempt.end", "job", func(o *model.Observation) { o.Adapter, o.Run = "script", "r1" })
			r.send(15, "session.start", "", join)
		}
		r.send(16, "skill.invoked", "", func(o *model.Observation) { o.Stage = "review" })
		r.end(20, "session.end", "", r.requests(11))
		spans := r.spans()
		return spans[len(spans)-1]
	}
	r := newUsageRun(t)
	span := launch(r, false)
	r.want(span, "complete", 1)
	if span["nodrail.stage"] != "check" || r.metric()["output/claude-sample-1/check"] != 2 {
		t.Errorf("stage of the launcher: %v %v", span, r.metric())
	}
	if skill := r.log("nodrail.skill.invoked"); skill["nodrail.stage"] != "review" || skill["nodrail.stage.inherited"] != nil {
		t.Errorf("a skill starts its own stage: %v", skill)
	}
	// A finished stage is not guessed, and the option gates the stage.
	r = newUsageRun(t)
	if span = launch(r, true); span["nodrail.stage"] != nil || r.metric()["output/claude-sample-1/"] != 2 {
		t.Errorf("closed launcher: %v", span)
	}
	r = newUsageRun(t)
	r.store.cfg.Projection.Usage = false
	started := r.send(5, "attempt.start", "job", func(o *model.Observation) { o.Adapter, o.Run, o.Stage = "script", "r1", "check" })
	r.send(10, "session.start", "", func(o *model.Observation) { o.Traceparent = started.Traceparent })
	r.end(20, "session.end", "", nil)
	if span = r.spans()[0]; span["nodrail.stage"] != nil || span["nodrail.usage.status"] != nil {
		t.Errorf("changed without the option: %v", span)
	}
}

func TestUsageWithoutMatchingStart(t *testing.T) {
	r := newUsageRun(t)
	r.end(20, "session.end", "", r.requests(11))
	if len(r.spans()) != 0 || len(r.metric()) != 0 {
		t.Errorf("unmatched end was counted: %v", r.metric())
	}
	summary, _ := r.store.Status()
	if summary.Counters["usage_unavailable"] != 0 {
		t.Errorf("counted as unavailable work: %v", summary.Counters)
	}
}

func TestUsageOfSeveralModels(t *testing.T) {
	r := newUsageRun(t)
	r.send(10, "session.start", "", nil)
	u := r.requests(11, 12)
	u.Requests[1].Model = "_OTHER"
	r.end(20, "session.end", "", u)
	span := r.spans()[0]
	r.want(span, "complete", 2)
	if span["gen_ai.response.model"] != nil || span["nodrail.usage.models"] != int64(2) {
		t.Errorf("several models: %v", span)
	}
	if got := r.metric(); got["output/claude-sample-1/"] != 2 || got["output/_OTHER/"] != 2 {
		t.Errorf("metric per model: %v", got)
	}
	// New names stop creating series once the cap is reached.
	r.send(30, "session.start", "", nil)
	u = &model.Usage{}
	for i := range maxModels + 5 {
		u.Requests = append(u.Requests, model.UsageRequest{At: r.at(31), Model: fmt.Sprintf("claude-%d", i), Output: 1})
	}
	r.end(40, "session.end", "", u)
	got := r.metric()
	if len(got) != 4+4+maxModels-1 || got["output/_OTHER/"] != 2+6 {
		t.Errorf("%d series, other %v", len(got), got["output/_OTHER/"])
	}
}

// Counts that do not fit the inbox must not cost the event itself.
func TestUsageNeverLosesTheEvent(t *testing.T) {
	r := newUsageRun(t)
	seconds := make([]int, 4096)
	for i := range seconds {
		seconds[i] = 11
	}
	hook := func(second int, op string, u *model.Usage) {
		t.Helper()
		*r.clock = r.at(second)
		leader, err := r.store.AdmitHook(model.Observation{Adapter: "claude-code", Run: "s1", Op: op, At: r.at(second), Observed: r.at(second), Usage: u})
		if err != nil {
			t.Fatal(err)
		}
		if leader != nil {
			leader.Close()
		}
		if err = r.store.RecoverInbox(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	hook(10, "session.start", nil)
	hook(20, "session.end", r.requests(seconds...))
	r.want(r.spans()[0], "complete", 4096)
	r.store.cfg.Limits.QueueBytes = 32 << 10
	hook(30, "session.start", nil)
	hook(40, "session.end", r.requests(seconds...))
	r.want(r.spans()[1], "unavailable", 0)
}
