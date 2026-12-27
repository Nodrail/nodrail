package engine

import (
	"slices"
	"time"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/model"
)

const maxModels = 20

// startUsage decides what a session's total will cover and which stage it
// belongs to. It runs once, when the session starts.
func startUsage(d *state, v *interval, previous interval, exists bool) {
	// The host repeats SessionStart after a compaction or an unclean exit,
	// without an end. Carry that usage unless another launcher owns it.
	if exists && !previous.Closed && previous.Parent == v.Parent {
		v.UsageFrom = previous.UsageFrom
		if v.UsageFrom.IsZero() {
			v.UsageFrom = previous.Start
		}
		v.Stage, v.StageRef = previous.Stage, previous.StageRef
	}
	// A session has a stage only when an open stage of this store launched it.
	for _, launcher := range d.Intervals {
		if launcher.Span == v.Parent && !launcher.Closed {
			v.Stage, v.StageRef = launcher.Stage, launcher.StageRef
		}
	}
}

// usage adds the token totals of one finished session or attempt. Requests
// before its start belong to earlier work in the same file.
func (s *Store) usage(d *state, now time.Time, v interval, u *model.Usage, attrs map[string]any, points []model.Point) []model.Point {
	from := v.Start
	if !v.UsageFrom.IsZero() {
		from = v.UsageFrom
	}
	partial := u.Partial || u.Since.After(from)
	var total model.UsageRequest
	models := map[string]model.UsageRequest{}
	for _, r := range u.Requests {
		if v.Span == "" || r.At.Before(from) {
			continue
		}
		partial = partial || r.Partial
		if r.Model == "" {
			continue
		}
		total = addUsage(total, r)
		models[r.Model] = addUsage(models[r.Model], r)
	}
	if len(models) == 0 {
		// Nothing readable is unknown, never zero.
		attrs["nodrail.usage.status"] = "unavailable"
		if v.Span != "" {
			d.Counters["usage_unavailable"]++
		}
		return points
	}
	attrs["nodrail.usage.status"] = "complete"
	if partial {
		attrs["nodrail.usage.status"] = "partial"
	}
	// By convention the input count includes cached tokens.
	attrs["gen_ai.usage.input_tokens"] = total.Input + total.CacheRead + total.CacheWrite
	attrs["gen_ai.usage.output_tokens"] = total.Output
	attrs["gen_ai.usage.cache_read.input_tokens"] = total.CacheRead
	attrs["gen_ai.usage.cache_write.input_tokens"] = total.CacheWrite
	if len(models) > 1 {
		attrs["nodrail.usage.models"] = len(models)
	}
	labelled := map[string]model.UsageRequest{}
	for name, r := range models {
		if len(models) == 1 {
			attrs["gen_ai.response.model"] = name
		}
		if !partial {
			label := d.modelLabel(name)
			labelled[label] = addUsage(labelled[label], r)
		}
	}
	for name, r := range labelled {
		for kind, value := range map[string]int64{"uncached_input": r.Input, "output": r.Output, "cache_read": r.CacheRead, "cache_write": r.CacheWrite} {
			if value == 0 {
				continue
			}
			labels := map[string]any{"nodrail.usage.type": kind, "gen_ai.response.model": name}
			if v.Stage != "" {
				labels["nodrail.stage"] = v.Stage
			}
			first, end := advance(d, now, config.UsageMetric, labels)
			points = append(points, model.Point{Name: config.UsageMetric, Unit: "{token}", Kind: "counter", Labels: labels, Start: first, End: end, Value: float64(value)})
		}
	}
	return points
}

func addUsage(a, b model.UsageRequest) model.UsageRequest {
	a.Input += b.Input
	a.Output += b.Output
	a.CacheRead += b.CacheRead
	a.CacheWrite += b.CacheWrite
	return a
}

// modelLabel bounds the metric series that model names can create.
func (d *state) modelLabel(name string) string {
	if slices.Contains(d.Models, name) || name == "_OTHER" {
		return name
	}
	if len(d.Models) >= maxModels {
		return "_OTHER"
	}
	d.Models = append(d.Models, name)
	return name
}
