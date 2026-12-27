package model

import "time"

type Observation struct {
	// Local-only comparison inputs for ordered host continuations.
	PromptDigest, StopDigest string `json:"-"`
	UntypedStop              bool   `json:"-"`
	// Local comparison only. Never project a hidden host name.
	MatchDigest string `json:"-"`
	// A successful native tool may deliver its caller's receipt. Keep the
	// actor digest separate from the tool's own match digest.
	DeliveryActor string `json:"-"`
	// Convenience commands require an exact open occurrence at admission.
	RequireStage                                                    bool `json:"-"`
	Diagnostic                                                      string
	Adapter, Run, Attempt, Actor, Parent, Tool, ToolName, Turn, ID  string
	Op, Source, Class, Provenance, ReceiptState, Model, Traceparent string
	At, Observed                                                    time.Time
	Data                                                            map[string]any
	Links                                                           []Link
	Fingerprint                                                     []byte
	Failure                                                         bool
	Stage                                                           string `json:",omitempty"`
	// Closed vocabulary and numbers only. Error text and commands never get here.
	ErrorType, Program string `json:",omitempty"`
	ExitCode           int64  `json:",omitempty"`
	Extra              *Observation
	// Token counts of the work that ended. Nil unless projection.usage is on.
	Usage *Usage `json:"-"`
}

// Usage lists model requests so the engine can keep those after a start.
// Since is set when older requests were not read. A request without a model has
// unknown counts.
type Usage struct {
	Requests []UsageRequest
	Since    time.Time
	Partial  bool
}
type UsageRequest struct {
	At                                   time.Time
	Model                                string
	Input, Output, CacheRead, CacheWrite int64
	Partial                              bool
}

type Link struct{ Relation, Target string }
type Resource struct{ Project, Instance, Version string }
type Log struct {
	Op, Trace, Span  string
	At, Observed     time.Time
	Flags            byte
	Attributes, Data map[string]any
}
type Span struct {
	Kind, Trace, ID, Parent string
	Flags                   byte
	Start, End              time.Time
	Attributes              map[string]any
	Links                   []SpanLink
	Failure                 bool
}
type SpanLink struct {
	Trace, Span, Relation string
	Flags                 byte
}
type Point struct {
	Name, Unit, Kind string
	Labels           map[string]any
	Start, End       time.Time
	Value            float64
	Bounds           []float64
}
type Batch struct {
	Signal  string
	Payload []byte
}
