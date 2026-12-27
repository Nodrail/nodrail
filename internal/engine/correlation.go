package engine

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"nodrail.local/observe/internal/input"
	"nodrail.local/observe/internal/model"
	"nodrail.local/observe/internal/signals"
)

type Ack struct {
	Line        int    `json:"line,omitempty"`
	Status      string `json:"status"`
	Code        string `json:"code,omitempty"`
	Event       string `json:"event,omitempty"`
	Run         string `json:"run,omitempty"`
	Attempt     string `json:"attempt,omitempty"`
	Traceparent string `json:"traceparent,omitempty"`
}

var revisionPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

func (s *Store) context() (map[string]string, string) {
	keys := map[string]string{}
	for name, k := range s.cfg.Keys {
		if k.Share != "export" {
			continue
		}
		value := os.Getenv(k.Env)
		if value != "" && len(value) <= 128 && utf8.ValidString(value) && strings.IndexFunc(value, unicode.IsControl) < 0 {
			keys[name] = value
		}
	}
	value := os.Getenv(s.cfg.RevisionEnv)
	if !revisionPattern.MatchString(value) {
		value = ""
	}
	return keys, value
}

func (s *Store) Admit(o model.Observation) (Ack, error) {
	return s.admit(o, nil, s.lockDeadline())
}

// AdmitAndReserve lets single-event commands wake the sender without
// competing for a second state lock immediately after each commit.
func (s *Store) AdmitAndReserve(o model.Observation) (Ack, string, error) {
	var token string
	ack, err := s.admit(o, &token, s.lockDeadline())
	return ack, token, err
}

func (s *Store) admit(o model.Observation, sender *string, deadline time.Time) (Ack, error) {
	acks, err := s.admitBatch([]model.Observation{o}, sender, deadline)
	return acks[0], err
}

// AdmitBatchAndReserve commits a bounded group of already validated script
// observations before the caller acknowledges any of them. A storage error
// rolls back the full group. Per-event duplicate decisions stay independent.
func (s *Store) AdmitBatchAndReserve(observations []model.Observation) ([]Ack, string, error) {
	var token string
	acks, err := s.admitBatch(observations, &token, s.lockDeadline())
	if err != nil {
		return nil, "", err
	}
	return acks, token, nil
}

func (s *Store) admitBatch(observations []model.Observation, sender *string, deadline time.Time) ([]Ack, error) {
	acks := make([]Ack, len(observations))
	keys, revision := s.context()
	err := s.transactionUntil(true, deadline, func(d *state, now time.Time) (bool, error) {
		changed, accepted := false, false
		for i, o := range observations {
			dirty, err := s.applyObservation(d, now, o, keys, revision, &acks[i])
			if err != nil {
				return false, err
			}
			changed = changed || dirty
			accepted = accepted || acks[i].Status == "accepted"
		}
		if sender != nil && accepted {
			*sender, _ = s.reserve(d, now)
		}
		return changed, nil
	})
	if err == ErrFull {
		_ = s.transaction(true, func(d *state, _ time.Time) (bool, error) {
			d.Counters["dropped"] += int64(len(observations))
			return true, nil
		})
	}
	return acks, err
}

func (s *Store) applyObservation(d *state, now time.Time, o model.Observation, currentKeys map[string]string, currentRevision string, result *Ack) (bool, error) {
	var ack Ack
	defer func() { *result = ack }()
	ack = Ack{Status: "accepted"}
	secret := d.Secret
	run := opaque(secret, s.cfg.Project, o.Adapter, "run", o.Run)
	sessionKey := opaque(secret, run, "session")
	session, hasSession := d.Intervals[sessionKey]
	native := o.Adapter != "script"
	scope := run
	if native {
		scope = sessionKey
		// Claude emits SessionStart again on resume and compaction. Child
		// and tool IDs belong to the host session, not that occurrence.
		if hasSession && o.Adapter != "claude-code" {
			scope = session.Ref
		}
	}
	var seenKey, fingerprint string
	if o.ID != "" {
		seenKey = opaque(secret, scope, "event", o.ID)
		payload := o.Fingerprint
		if payload == nil {
			normalized := o
			normalized.At, normalized.Observed = time.Time{}, time.Time{}
			payload, _ = json.Marshal(normalized)
		}
		fingerprint = opaque(secret, string(payload))
		if previous, exists := d.Seen[seenKey]; exists {
			if previous.Fingerprint != fingerprint {
				d.Counters["rejected"]++
				ack = Ack{Status: "rejected", Code: "duplicate_id_conflict"}
			} else {
				ack = previous.Ack
				ack.Status = "duplicate"
				d.Counters["duplicate"]++
			}
			return true, nil
		}
		ack.Event = seenKey
	} else {
		id, err := s.id(16)
		if err != nil {
			return false, err
		}
		ack.Event = id
	}
	if hasSession {
		run = session.Ref
	}
	ack.Run = run
	kind, _, _ := strings.Cut(o.Op, ".")
	key := opaque(secret, scope, "attempt", o.Attempt)
	switch kind {
	case "session":
		key = sessionKey
	case "tool":
		key = opaque(secret, scope, "tool", o.Tool)
	case "attempt":
		if native {
			key = opaque(secret, scope, "attempt", o.Attempt, o.Turn)
		}
	}
	v, exists := d.Intervals[key]
	o.UntypedStop = o.UntypedStop && !exists
	ordered := o.Adapter == "claude-code" && kind == "attempt" && s.cfg.Hosts[o.Adapter].Continuations == "ordered"
	var prompt, stop string
	if ordered {
		if o.PromptDigest != "" {
			prompt = opaque(secret, key, "prompt", o.PromptDigest)
		}
		if o.StopDigest != "" {
			stop = opaque(secret, key, "stop", prompt, o.StopDigest)
		}
	}
	match := ""
	if native && o.MatchDigest != "" {
		match = opaque(secret, scope, kind, "name", o.MatchDigest)
	}
	// Validate within the commit to avoid closing a different or expired
	// stage between a separate status lookup and the write.
	if o.RequireStage {
		code := ""
		switch {
		case o.Op == "attempt.start":
			if o.Parent != "" {
				parent, found := d.Intervals[opaque(secret, scope, "attempt", o.Parent)]
				if !found || parent.Closed {
					code = "parent_not_open"
				}
			}
		case native || !exists || v.Closed || v.Stage == "":
			code = "stage_not_open"
		case o.Op == "attempt.end" && (v.Stage != o.Stage || v.Ref != v.StageRef):
			code = "stage_mismatch"
		case o.Op == "record" && o.Class != "receipt":
			code = "invalid_receipt"
		}
		if code != "" {
			d.Counters["rejected"]++
			ack = Ack{Status: "rejected", Code: code}
			return true, nil
		}
	}
	attrs := map[string]any{
		"nodrail.adapter": o.Adapter, "nodrail.run": run, "nodrail.event.id": ack.Event,
		"nodrail.provenance": o.Provenance, "nodrail.clock": "reported",
	}
	if native {
		attrs["nodrail.clock"] = "arrival"
	}
	if o.ReceiptState != "" {
		attrs["nodrail.receipt.state"] = o.ReceiptState
	}
	if o.Source != "" {
		attrs["nodrail.source"], attrs["nodrail.class"] = o.Source, o.Class
	}
	if o.Model != "" && s.cfg.Projection.Names {
		attrs["nodrail.model"] = o.Model
	}
	if o.Turn != "" {
		attrs["nodrail.turn"] = opaque(secret, scope, "turn", o.Turn)
	}
	if o.Tool != "" {
		attrs["nodrail.tool.id"] = opaque(secret, scope, "tool", o.Tool)
	}
	if o.Failure {
		attrs["nodrail.tool.failure"] = true
	}
	if o.ErrorType != "" {
		attrs["error.type"] = o.ErrorType
	}
	if o.ExitCode != 0 {
		attrs["process.exit.code"] = o.ExitCode
	}
	if o.Program != "" {
		attrs["nodrail.tool.program"] = o.Program
	}
	if native && s.cfg.Projection.NativeIDs {
		attrs["session.id"] = o.Run
		if o.Tool != "" {
			attrs["gen_ai.tool.call.id"] = o.Tool
		}
	}
	reference := key
	if !native {
		ack.Attempt = key
		attrs["nodrail.attempt"] = key
	}
	start := o.Op == "attempt.start" || o.Op == "session.start" || o.Op == "tool.start"
	end := o.Op == "attempt.end" || o.Op == "session.end" || o.Op == "tool.end"
	var span *model.Span
	duration := -1.0

	if start {
		if exists && (!native || (kind != "session" && !v.Closed)) {
			if !native {
				d.Counters["rejected"]++
				ack = Ack{Status: "rejected", Code: "attempt_exists"}
				return true, nil
			}
			attrs["nodrail.incomplete"] = "ambiguous_start"
			if o.Adapter == "claude-code" && kind == "attempt" {
				v.Turn = "ambiguous_reuse"
				d.Intervals[key] = v
			}
			v = interval{}
		} else {
			previous := v
			v = interval{Run: run, Ref: reference, Kind: kind, Match: match, Start: o.At, Seen: now,
				Caller: "root", Keys: currentKeys, Revision: currentRevision, Flags: 1}
			if s.cfg.Projection.Names {
				v.Actor, v.ToolName = o.Actor, o.ToolName
			}
			if native {
				var err error
				v.Ref, err = s.id(16)
				if err != nil {
					return false, err
				}
			}
			var err error
			v.Span, err = s.id(8)
			if err != nil {
				return false, err
			}
			// A mapped start owns an occurrence even if the same actor or
			// stage appears several times. Pin its identity through the end.
			if o.Stage != "" {
				v.Stage, v.StageRef = o.Stage, v.Ref
			}
			if kind == "session" {
				if exists && !previous.Closed {
					d.Counters["incomplete"]++
				}
				v.Run, v.Caller = v.Ref, "root"
				// Retried or resumed sessions may share one remote parent.
				if trace, parent, flags, ok := input.TraceContext(o.Traceparent); ok {
					v.Trace, v.Parent, v.Flags, v.ParentKind, v.Caller = trace, parent, flags, "remote", "explicit"
				}
				if s.cfg.Projection.Usage {
					startUsage(d, &v, previous, exists)
				}
				ack.Run, attrs["nodrail.run"] = v.Run, v.Run
			} else if native {
				v.Caller = "unknown"
				if hasSession && !session.Closed {
					v.Trace, v.Parent, v.Flags, v.ParentKind = session.Trace, session.Span, session.Flags, "session"
				}
				if kind == "tool" && o.Attempt != "" {
					owner, ok := nativeCaller(d, secret, scope, o.Attempt, o.Turn)
					if ok {
						v.Trace, v.Parent, v.Flags, v.ParentKind, v.Caller = owner.Trace, owner.Span, owner.Flags, "direct", "explicit"
						v.Actor = owner.Actor
						if o.Adapter == "claude-code" {
							v.Run, v.ParentRef = owner.Run, owner.Ref
						}
						if v.Stage == "" && owner.Turn != "ambiguous_reuse" && (!hasSession || !session.Closed) {
							v.Stage, v.StageRef = owner.Stage, owner.StageRef
						}
					}
				}
			} else if o.Parent != "" {
				v.ParentRef = opaque(secret, scope, "attempt", o.Parent)
				if parent, found := d.Intervals[v.ParentRef]; found {
					v.Trace, v.Parent, v.Flags, v.ParentKind, v.Caller = parent.Trace, parent.Span, parent.Flags, "direct", "explicit"
					if v.Stage == "" && !parent.Closed {
						v.Stage, v.StageRef = parent.Stage, parent.StageRef
					}
				} else {
					v.ParentKind, v.Caller = "unresolved", "unknown"
				}
			} else if o.Traceparent != "" {
				v.Trace, v.Parent, v.Flags, _ = input.TraceContext(o.Traceparent)
				v.ParentKind, v.Caller = "remote", "explicit"
				for _, known := range d.Intervals {
					if known.Run == run && known.ParentKind == "remote" && known.Trace == v.Trace && known.Parent == v.Parent {
						d.Counters["rejected"]++
						ack = Ack{Status: "rejected", Code: "duplicate_context"}
						return true, nil
					}
				}
			} else {
				for _, known := range d.Intervals {
					if known.Run == run && (known.Caller == "root" || known.ParentKind == "remote") {
						d.Counters["rejected"]++
						ack = Ack{Status: "rejected", Code: "ambiguous_root"}
						return true, nil
					}
				}
			}
			if v.Trace == "" {
				var err error
				v.Trace, err = s.id(16)
				if err != nil {
					return false, err
				}
			}
			if kind == "tool" {
				if o.Turn != "" {
					v.Turn = opaque(secret, scope, "turn", o.Turn)
				}
				if o.Attempt != "" {
					v.Owner = opaque(secret, scope, "tool-caller", o.Attempt)
				}
			}
			v.Prompt = prompt
			if native && exists && previous.Closed && o.Turn == "" && kind == "attempt" {
				// Never discard replay protection to accept another occurrence.
				// A repeated start while still open takes the ambiguous path above.
				if ordered && match != "" && match == previous.Match && len(previous.Stops) > 0 && len(previous.Stops) < 64 {
					v.Previous, v.Stops = previous.Ref, previous.Stops
				} else {
					v.Turn = "ambiguous_reuse"
				}
			}
			d.Intervals[key] = v
		}
	} else {
		switch {
		case native && end && exists && !v.Closed && match != "" && v.Match != "" && match != v.Match:
			attrs["nodrail.incomplete"] = "mismatched_" + kind + "_end"
			v = interval{}
		case end && kind == "tool" && exists && ((v.Turn != "" && o.Turn != "" && v.Turn != opaque(secret, scope, "turn", o.Turn)) ||
			(v.Owner != "" && o.Attempt != "" && v.Owner != opaque(secret, scope, "tool-caller", o.Attempt))):
			attrs["nodrail.incomplete"] = "mismatched_tool_end"
			v = interval{}
		case end && (!exists || v.Closed || v.Turn == "ambiguous_reuse"):
			attrs["nodrail.incomplete"] = "missing_start"
			if o.UntypedStop {
				attrs["nodrail.incomplete"] = "untyped_stop"
			} else if exists && v.Turn == "ambiguous_reuse" {
				attrs["nodrail.incomplete"] = "ambiguous_end"
			}
			v = interval{}
		// A background child can finish under a different parent prompt. For its
		// first occurrence the scoped agent ID plus matching, nonempty role
		// identifies one open start. Reused IDs still need the prompt fence.
		case ordered && end && v.Previous == "" && prompt != "" && v.Prompt != "" && prompt != v.Prompt &&
			(match == "" || match != v.Match || stop == "" || o.At.Before(v.Start)):
			attrs["nodrail.incomplete"] = "mismatched_attempt_end"
			v = interval{}
		case ordered && end && v.Previous != "" && (match == "" || stop == "" || prompt != v.Prompt || o.At.Before(v.Start)):
			attrs["nodrail.incomplete"] = "mismatched_attempt_end"
			v = interval{}
		case ordered && end && slices.Contains(v.Stops, stop):
			// Indistinguishable from a replay. Keep the start open for a distinct stop.
			attrs["nodrail.incomplete"] = "possible_replay"
			v = interval{}
		case end:
			if stop != "" {
				v.Stops = append(v.Stops, stop)
			}
			v.Closed, v.Seen = true, now
			d.Intervals[key] = v
			if o.At.Before(v.Start) {
				attrs["nodrail.incomplete"] = "invalid_time"
				d.Counters["invalid_time"]++
			} else {
				duration = float64(o.At.Unix()-v.Start.Unix())*1000 + float64(o.At.Nanosecond()-v.Start.Nanosecond())/1e6
			}
		case o.Op == "record" && !native && !exists:
			attrs["nodrail.incomplete"] = "missing_start"
		case native && !exists && hasSession && !session.Closed && !end:
			v = session
		case exists && !v.Closed:
			v.Seen = now
			d.Intervals[key] = v
		}
	}
	// Pair a continuation with the run that opened it.
	if native && v.Span != "" && (kind == "attempt" || kind == "tool") {
		ack.Run, attrs["nodrail.run"] = v.Run, v.Run
	}
	var late *model.Log
	if o.DeliveryActor != "" {
		late = s.acceptDelivery(d, scope, &o, v, attrs, ack.Event)
	}
	if o.Adapter == "claude-code" && o.Op == "attempt.end" && v.Span != "" {
		s.resolveReceipt(d, key, &v, &o, attrs)
	}
	if native && end && v.Span == "" {
		// Keep the diagnostic, but don't count a claim without a matched
		// attempt or consume the ID of a subsequent legitimate end.
		if o.Extra != nil {
			o.Extra = nil
			attrs["nodrail.receipt.state"] = "unmatched"
			d.Counters["unmatched_receipts"]++
		}
		if seenKey != "" {
			id, err := s.id(16)
			if err != nil {
				return false, err
			}
			seenKey = ""
			ack.Event, attrs["nodrail.event.id"] = id, id
		}
	}
	if native && o.Attempt != "" && kind == "attempt" {
		if o.Adapter == "claude-code" {
			attrs["nodrail.agent.ref"] = key
			if v.Previous != "" {
				attrs["nodrail.agent.previous"] = v.Previous
				attrs["nodrail.correlation"] = "ordered"
			}
		}
		if v.Ref != "" {
			attrs["nodrail.attempt"] = v.Ref
		} else {
			attrs["nodrail.attempt"] = key
		}
	}
	if v.ParentRef != "" {
		attrs["nodrail.parent.ref"] = v.ParentRef
	}
	s.projectContext(d, attrs, v, o, currentKeys, currentRevision, ack.Event, native && hasSession && !session.Closed && kind != "session")
	for i, link := range o.Links {
		prefix := fmt.Sprintf("nodrail.link.%d.", i)
		targetKey := opaque(secret, scope, "attempt", link.Target)
		attrs[prefix+"relation"], attrs[prefix+"target"], attrs[prefix+"state"] = link.Relation, targetKey, "unresolved"
		if target, found := d.Intervals[targetKey]; found {
			attrs[prefix+"state"] = "resolved"
			if v.Span != "" && !v.Closed {
				if len(v.Links) >= 32 {
					d.Counters["link_overflow"]++
				} else {
					v.Links = append(v.Links, model.SpanLink{Trace: target.Trace, Span: target.Span, Relation: link.Relation, Flags: target.Flags})
					d.Intervals[key] = v
				}
			}
		}
	}
	if v.Span != "" && start {
		ack.Traceparent = fmt.Sprintf("00-%s-%s-%02x", v.Trace, v.Span, v.Flags)
	}
	l := model.Log{Op: o.Op, At: o.At, Observed: o.Observed, Trace: v.Trace, Span: v.Span, Flags: v.Flags, Attributes: attrs, Data: o.Data}
	logs := []model.Log{l}
	var points []model.Point
	if o.ErrorType != "" {
		points = s.measure(d, now, "@tool_failure", map[string]any{"error.type": o.ErrorType}, points)
	}
	if late != nil {
		logs = append(logs, *late)
		points = s.measure(d, now, late.Attributes["nodrail.source"].(string), late.Data, points)
	}
	if o.Source != "" {
		points = s.measure(d, now, o.Source, o.Data, points)
	}
	if o.Extra != nil {
		a := maps.Clone(attrs)
		a["nodrail.event.id"] = opaque(secret, ack.Event, "receipt")
		a["nodrail.provenance"], a["nodrail.source"], a["nodrail.class"] = "agent", o.Extra.Source, o.Extra.Class
		extra := l
		extra.Op, extra.Attributes, extra.Data = "record", a, o.Extra.Data
		logs = append(logs, extra)
		points = s.measure(d, now, o.Extra.Source, o.Extra.Data, points)
	}
	if o.Usage != nil {
		// After the receipt copied its fields, so totals appear once per event.
		points = s.usage(d, now, v, o.Usage, attrs, points)
	}
	if end && duration >= 0 {
		a := maps.Clone(attrs)
		delete(a, "nodrail.event.id")
		span = &model.Span{Kind: v.Kind, Trace: v.Trace, ID: v.Span, Parent: v.Parent, Flags: v.Flags, Start: v.Start, End: o.At, Attributes: a, Links: v.Links, Failure: o.Failure}
		if kind == "attempt" {
			points = s.measure(d, now, "@attempt", map[string]any{"duration_ms": duration}, points)
		}
	}
	items, err := signals.Encode(model.Resource{Project: s.cfg.Project, Instance: d.Instance, Version: s.version}, logs, span, points)
	if err != nil {
		return false, ErrState
	}
	total := queueBytes(d.Queue)
	for _, item := range items {
		total += len(item.Payload)
	}
	if total > s.cfg.Limits.QueueBytes || len(d.Queue)+len(items) > s.cfg.Limits.QueueItems {
		return false, ErrFull
	}
	for _, item := range items {
		d.Queue = append(d.Queue, batch{ID: opaque(secret, ack.Event, item.Signal), Event: seenKey, Signal: item.Signal, Created: now, Due: now, Payload: item.Payload})
	}
	if seenKey != "" {
		d.Seen[seenKey] = seen{Fingerprint: fingerprint, At: now, Ack: ack}
	}
	account(d, key, v, o, span != nil)
	s.bound(d, now)
	d.Counters["accepted"]++
	return true, nil
}

func nativeCaller(d *state, secret, scope, attempt, turn string) (interval, bool) {
	owner, ok := d.Intervals[opaque(secret, scope, "attempt", attempt, turn)]
	if ok && !owner.Closed && owner.Turn != "ambiguous_reuse" {
		return owner, true
	}
	if turn != "" {
		owner, ok = d.Intervals[opaque(secret, scope, "attempt", attempt, "")]
		if ok && !owner.Closed && owner.Turn != "ambiguous_reuse" {
			return owner, true
		}
	}
	return interval{}, false
}

func (s *Store) measure(d *state, now time.Time, source string, data map[string]any, points []model.Point) []model.Point {
	names := slices.Sorted(maps.Keys(s.cfg.Measures))
	for _, name := range names {
		m := s.cfg.Measures[name]
		if m.Source != source {
			continue
		}
		value := 1.0
		if m.Field != "" {
			sample, exists := data[m.Field]
			if !exists {
				// Optional values are unknown, never an implicit zero.
				d.Counters["missing_sample"]++
				continue
			}
			switch v := sample.(type) {
			case int64:
				value = float64(v)
			case float64:
				value = v
			default:
				d.Counters["invalid_sample"]++
				continue
			}
		}
		if m.Kind == "counter" && value < 0 {
			d.Counters["invalid_sample"]++
			continue
		}
		labels := make(map[string]any, len(m.By))
		for _, dim := range m.By {
			labels[dim] = data[dim]
		}
		first, end := advance(d, now, name, labels)
		points = append(points, model.Point{Name: name, Unit: m.Unit, Kind: m.Kind, Labels: labels, Start: first, End: end, Value: value, Bounds: m.Bounds})
	}
	return points
}

// advance opens the next delta window of one series.
func advance(d *state, now time.Time, name string, labels map[string]any) (first, end time.Time) {
	encoded, _ := json.Marshal(labels)
	series := opaque(d.Secret, "series", name, string(encoded))
	first = now.Add(-time.Nanosecond)
	if last, ok := d.Cursors[series]; ok {
		first = last
	}
	end = now
	if !end.After(first) {
		end = first.Add(time.Nanosecond)
	}
	d.Cursors[series] = end
	return first, end
}

func (s *Store) bound(d *state, now time.Time) {
	// Sort only when crossing a bound. Opaque keys break ties deterministically.
	active, closed := 0, 0
	for _, v := range d.Intervals {
		if v.Closed {
			closed++
		} else {
			active++
		}
	}
	capOld := 4 * s.cfg.Limits.ActiveItems
	for active > s.cfg.Limits.ActiveItems || closed > capOld {
		evictClosed := closed > capOld
		key := ""
		var at time.Time
		for k, v := range d.Intervals {
			if v.Closed != evictClosed {
				continue
			}
			if key == "" || v.Seen.Before(at) || v.Seen.Equal(at) && k < key {
				key, at = k, v.Seen
			}
		}
		removed := d.Intervals[key]
		delete(d.Intervals, key)
		if evictClosed {
			closed--
		} else {
			active--
			s.abandon(d, removed, now, "evicted")
		}
		d.Counters["evicted"]++
	}
	if len(d.Seen) <= capOld {
		return
	}
	// Keep the event fingerprint while any of its signals is outstanding.
	// These extra entries are bounded by the queue item limit.
	pending := make(map[string]bool)
	for _, q := range d.Queue {
		if q.Event != "" {
			pending[q.Event] = true
		}
	}
	old := make([]string, 0, len(d.Seen))
	for key := range d.Seen {
		if !pending[key] {
			old = append(old, key)
		}
	}
	if len(old) > capOld {
		sort.Slice(old, func(i, j int) bool {
			a, b := d.Seen[old[i]].At, d.Seen[old[j]].At
			return a.Before(b) || a.Equal(b) && old[i] < old[j]
		})
		for _, key := range old[:len(old)-capOld] {
			delete(d.Seen, key)
			d.Counters["evicted"]++
		}
	}
}

func (s *Store) count(counter string) error {
	return s.transaction(true, func(d *state, _ time.Time) (bool, error) { d.Counters[counter]++; return true, nil })
}

func (s *Store) Reject() error { return s.count("rejected") }

func (s *Store) UsageUnavailable() { _ = s.count("usage_unavailable") }

// Keep the context observed at start across environment changes.
func (s *Store) projectContext(d *state, attrs map[string]any, v interval, o model.Observation, currentKeys map[string]string, currentRevision, event string, sessionParent bool) {
	set := func(name, value string) {
		if value != "" {
			attrs["nodrail."+name] = value
		}
	}
	if v.Span != "" {
		for name, value := range v.Keys {
			attrs["nodrail.key."+name] = value
		}
		if v.Stage != "" {
			set("stage", v.Stage)
			set("stage.ref", v.StageRef)
			if v.Ref != v.StageRef {
				attrs["nodrail.stage.inherited"] = true
			}
		}
		set("revision", v.Revision)
		if v.Revision != "" {
			set("revision.source", "reported")
		}
		if v.Revision != currentRevision || !maps.Equal(v.Keys, currentKeys) {
			attrs["nodrail.context.drift"] = true
			d.Counters["drift"]++
		}
		set("caller", v.Caller)
		set("parent.kind", v.ParentKind)
		if s.cfg.Projection.Names {
			set("actor", v.Actor)
			set("tool.name", v.ToolName)
		}
	} else {
		if sessionParent {
			set("caller", "unknown")
			set("parent.kind", "session")
		}
		for name, value := range currentKeys {
			attrs["nodrail.key."+name] = value
		}
		if s.cfg.Projection.Names {
			set("actor", o.Actor)
			set("tool.name", o.ToolName)
		}
	}
	if o.Op == "skill.invoked" && o.Stage != "" {
		// An invocation without a paired stop gets a point reference.
		// Never attach a stage to the whole containing session.
		set("stage", o.Stage)
		set("stage.ref", event)
		delete(attrs, "nodrail.stage.inherited")
	}
}
