package engine

import (
	"encoding/json"

	"nodrail.local/observe/internal/model"
)

// One bounded claim per native interval. Only projected fields are kept,
// never the message, local-only fields, host IDs or a transcript path.
type nativeClaim struct {
	Source, Digest string
	Data           json.RawMessage `json:",omitempty"`
	Conflict       bool            `json:",omitempty"`
}

func claim(secret string, extra *model.Observation) *nativeClaim {
	data, _ := json.Marshal(extra.Data)
	return &nativeClaim{Source: extra.Source, Digest: opaque(secret, "claim", extra.Source, string(data)), Data: data}
}

// Only the already-validated export projection crosses a store transaction.
// Restore the numeric types used by the OTLP encoder after the JSON roundtrip.
func (s *Store) projectedClaim(c *nativeClaim) *model.Observation {
	var data map[string]any
	if json.Unmarshal(c.Data, &data) != nil {
		return nil
	}
	shape := s.cfg.Shapes[s.cfg.Sources[c.Source].Shape]
	for k, v := range data {
		if n, ok := v.(float64); ok && shape.Fields[k].Type == "integer" {
			data[k] = int64(n)
		}
	}
	return &model.Observation{Source: c.Source, Class: "receipt", Provenance: "agent", Data: data}
}

func markConflict(d *state, v *interval, attrs map[string]any) {
	if !v.Claim.Conflict {
		d.Counters["receipt_conflicts"]++
	}
	v.Claim.Conflict = true
	v.Claim.Data = nil
	attrs["nodrail.receipt.state"] = "conflict"
}

// A delivery is evidence for its exact caller, never for the tool itself.
// Its successful post must match both the original tool and its owning
// occurrence. A stop may arrive between the pre and post hooks.
func (s *Store) acceptDelivery(d *state, scope string, o *model.Observation, tool interval, attrs map[string]any, event string) *model.Log {
	extra := o.Extra
	o.Extra = nil
	if extra == nil {
		return nil
	}
	key := opaque(d.Secret, scope, "attempt", o.Attempt, o.Turn)
	owner, ok := d.Intervals[key]
	if !ok || tool.Span == "" || tool.Match == "" || tool.ParentRef != owner.Ref || tool.Parent != owner.Span ||
		tool.Caller != "explicit" || owner.Turn == "ambiguous_reuse" ||
		owner.Match != opaque(d.Secret, scope, "attempt", "name", o.DeliveryActor) {
		attrs["nodrail.receipt.state"] = "unmatched"
		d.Counters["unmatched_receipts"]++
		return nil
	}
	c := claim(d.Secret, extra)
	if owner.Claim != nil {
		if owner.Claim.Conflict || owner.Claim.Digest != c.Digest {
			markConflict(d, &owner, attrs)
			d.Intervals[key] = owner
		} else {
			attrs["nodrail.receipt.state"] = "duplicate"
		}
		return nil
	}
	owner.Claim = c
	if !owner.Closed {
		attrs["nodrail.receipt.state"] = "pending"
		d.Intervals[key] = owner
		return nil
	}
	// A verified terminal tool arrived after the stop. Emit one receipt
	// on the original span without synthesizing another completion.
	c.Data = nil
	owner.Receipt = true
	d.Intervals[key] = owner
	d.Counters["attempts_with_receipt"]++
	a := map[string]any{"nodrail.run": owner.Run, "nodrail.attempt": owner.Ref,
		"nodrail.event.id": opaque(d.Secret, event, "receipt"), "nodrail.adapter": o.Adapter,
		"nodrail.provenance": "agent", "nodrail.source": extra.Source, "nodrail.class": "receipt",
		"nodrail.receipt.state": "valid", "nodrail.clock": "arrival"}
	for k, val := range owner.Keys {
		a["nodrail.key."+k] = val
	}
	if owner.Actor != "" {
		a["nodrail.actor"] = owner.Actor
	}
	a["nodrail.agent.ref"] = key
	if owner.Previous != "" {
		a["nodrail.agent.previous"] = owner.Previous
		a["nodrail.correlation"] = "ordered"
	}
	if owner.Stage != "" {
		a["nodrail.stage"] = owner.Stage
		a["nodrail.stage.ref"] = owner.StageRef
	}
	if owner.Revision != "" {
		a["nodrail.revision"] = owner.Revision
		a["nodrail.revision.source"] = "reported"
	}
	return &model.Log{Op: "record", At: o.At, Observed: o.Observed, Trace: owner.Trace, Span: owner.Span, Flags: owner.Flags, Attributes: a, Data: extra.Data}
}

func (s *Store) resolveReceipt(d *state, key string, v *interval, o *model.Observation, attrs map[string]any) {
	if v.Claim == nil && o.Extra == nil {
		return
	}
	if v.Claim == nil {
		v.Claim = claim(d.Secret, o.Extra)
	} else if v.Claim.Conflict || (o.Extra != nil && claim(d.Secret, o.Extra).Digest != v.Claim.Digest) {
		markConflict(d, v, attrs)
		o.Extra = nil
	} else if o.Extra == nil {
		o.Extra = s.projectedClaim(v.Claim)
		if o.Extra != nil {
			attrs["nodrail.receipt.state"] = "valid"
		} else {
			attrs["nodrail.receipt.state"] = "invalid"
		}
	}
	v.Claim.Data = nil
	d.Intervals[key] = *v
}
