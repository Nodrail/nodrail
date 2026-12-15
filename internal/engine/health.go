package engine

import (
	"time"

	"nodrail.local/observe/internal/model"
	"nodrail.local/observe/internal/signals"
)

// Count only accepted observations. Retries, inherited tool spans, and point
// observations are not new stage occurrences.
func account(d *state, key string, v interval, o model.Observation, completed bool) {
	if o.Adapter != "script" && o.Op == "attempt.end" {
		switch {
		case completed:
			d.Counters["native_attempts_completed"]++
			if v.Previous != "" {
				d.Counters["native_continuations_completed"]++
			}
		case v.Span == "" && o.UntypedStop:
			d.Counters["native_untyped_stops"]++
		case v.Span == "":
			d.Counters["native_unmatched_stops"]++
		}
	}
	if v.Span == "" {
		return
	}
	if o.Op == "tool.start" {
		d.Counters["tools_started"]++
		if v.Caller == "explicit" {
			d.Counters["tools_with_owner"]++
		}
	}
	if v.Stage != "" && v.StageRef == v.Ref {
		switch o.Op {
		case "attempt.start", "tool.start":
			d.Counters["stages_started"]++
		case "attempt.end", "tool.end":
			if completed {
				d.Counters["stages_completed"]++
			} else {
				d.Counters["stages_incomplete"]++
			}
		}
	}
	if v.Kind != "attempt" {
		return
	}
	if o.Op == "attempt.start" {
		d.Counters["attempts_started"]++
	}
	if !v.Receipt && (o.Class == "receipt" || (o.Extra != nil && o.Extra.Class == "receipt")) {
		v.Receipt = true
		d.Counters["attempts_with_receipt"]++
		d.Intervals[key] = v
	}
	if !v.Evidence && o.Class == "evidence" {
		v.Evidence = true
		d.Counters["attempts_with_evidence"]++
		d.Intervals[key] = v
	}
}

// Losing an interval is not evidence that the underlying work ended.
func (s *Store) abandon(d *state, v interval, now time.Time, reason string) {
	d.Counters["incomplete"]++
	if v.Stage == "" || v.Ref != v.StageRef {
		return
	}
	d.Counters["stages_incomplete"]++
	// A destination or projection change must never export old context.
	if reason == "generation_changed" {
		return
	}
	attrs := map[string]any{"nodrail.stage": v.Stage, "nodrail.stage.ref": v.StageRef,
		"nodrail.run": v.Run, "nodrail.incomplete": reason, "nodrail.provenance": "engine"}
	if err := s.enqueueDiagnostic(d, model.Log{Op: "stage.incomplete", At: now, Observed: now, Trace: v.Trace, Span: v.Span, Flags: v.Flags, Attributes: attrs}); err != nil {
		d.Counters["diagnostics_dropped"]++
	}
}

func (s *Store) enqueueDiagnostic(d *state, log model.Log) error {
	if len(d.Queue) >= s.cfg.Limits.QueueItems {
		return ErrFull
	}
	id, err := s.id(16)
	if err != nil {
		return err
	}
	log.Attributes["nodrail.event.id"] = id
	items, err := signals.Encode(model.Resource{Project: s.cfg.Project, Instance: d.Instance, Version: s.version}, []model.Log{log}, nil, nil)
	if err != nil || len(items) != 1 {
		return ErrState
	}
	item := items[0]
	if len(item.Payload)+queueBytes(d.Queue) > s.cfg.Limits.QueueBytes {
		return ErrFull
	}
	d.Queue = append(d.Queue, batch{ID: id, Signal: item.Signal, Created: log.Observed, Due: log.Observed, Payload: item.Payload})
	return nil
}

// ExportHealth is an explicit snapshot, never a side effect of delivery.
// Only bounded engine-owned fields may appear. No team data or event IDs
// from the observed workload are copied into a snapshot.
func (s *Store) ExportHealth() (Summary, error) {
	var result Summary
	if s.generation == "" {
		return result, ErrState
	}
	timeout := s.hookTimeoutMarker(false)
	var enqueueErr error
	err := s.transaction(true, func(d *state, now time.Time) (bool, error) {
		result = summarize(d, now)
		if err := s.inboxStatus(d, &result); err != nil {
			return false, err
		}
		result.HookLockTimeoutSeen = timeout
		counts := map[string]any{}
		for _, name := range []string{
			"accepted", "duplicate", "rejected", "incomplete", "expired", "evicted", "stale",
			"dropped", "retry", "failed", "delivered", "partial", "receiver_rejected", "diagnostics_dropped",
			"stages_started", "stages_completed", "stages_incomplete", "tools_started", "tools_with_owner",
			"attempts_started", "attempts_with_receipt", "attempts_with_evidence", "unmatched_receipts",
			"native_attempts_completed", "native_continuations_completed", "native_unmatched_stops", "native_untyped_stops", "receipt_conflicts",
			"missing_sample", "invalid_sample",
			"inbox_processed", "inbox_expired",
		} {
			counts[name] = d.Counters[name]
		}
		data := map[string]any{"counters": counts, "pending": result.Pending, "pending_bytes": result.Bytes, "oldest_ms": result.OldestMS, "active_intervals": result.Active, "hook_lock_timeout_seen": timeout}
		data["inbox_pending"], data["inbox_held"] = result.InboxPending, result.InboxHeld
		data["inbox_write_failed"], data["inbox_delayed"] = result.InboxWriteFailed, result.InboxDelayed
		// Commit expiry diagnostics even if they filled the last queue slot.
		enqueueErr = s.enqueueDiagnostic(d, model.Log{Op: "health", At: now, Observed: now, Attributes: map[string]any{"nodrail.provenance": "engine"}, Data: data})
		return enqueueErr == nil, nil
	})
	if err != nil {
		return result, err
	}
	return result, enqueueErr
}
