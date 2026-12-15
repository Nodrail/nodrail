package input

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/model"
)

const MaxLine = 64 << 10

var idPattern = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,128}$`)
var tracePattern = regexp.MustCompile(`^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$`)
var utcPattern = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$`)

type Error string

func (e Error) Error() string { return string(e) }

func tokens(d *json.Decoder, depth int) (any, error) {
	if depth > 16 {
		return nil, Error("json_depth")
	}
	t, err := d.Token()
	if err != nil {
		return nil, Error("invalid_json")
	}
	switch t {
	case json.Delim('{'):
		fields := map[string]any{}
		for d.More() {
			key, err := d.Token()
			if err != nil {
				return nil, Error("invalid_json")
			}
			name, ok := key.(string)
			if !ok {
				return nil, Error("invalid_json")
			}
			if _, seen := fields[name]; seen {
				return nil, Error("duplicate_json_key")
			}
			value, err := tokens(d, depth+1)
			if err != nil {
				return nil, err
			}
			fields[name] = value
		}
		if _, err := d.Token(); err != nil {
			return nil, Error("invalid_json")
		}
		return fields, nil
	case json.Delim('['):
		list := []any{}
		for d.More() {
			value, err := tokens(d, depth+1)
			if err != nil {
				return nil, err
			}
			list = append(list, value)
		}
		if _, err := d.Token(); err != nil {
			return nil, Error("invalid_json")
		}
		return list, nil
	default:
		return t, nil
	}
}

func Object(raw []byte) (map[string]any, error) {
	if !utf8.Valid(raw) {
		return nil, Error("invalid_utf8")
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	value, err := tokens(d, 1)
	if err != nil {
		return nil, err
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return nil, Error("invalid_json")
	}
	fields, ok := value.(map[string]any)
	if !ok {
		return nil, Error("expected_object")
	}
	return fields, nil
}

func TraceContext(value string) (trace, parent string, flags byte, ok bool) {
	if !tracePattern.MatchString(value) {
		return
	}
	trace, parent = value[3:35], value[36:52]
	if strings.Trim(trace, "0") == "" || strings.Trim(parent, "0") == "" {
		return "", "", 0, false
	}
	b, _ := hex.DecodeString(value[53:55])
	return trace, parent, b[0], true
}

func Script(raw []byte, cfg *config.Config, now time.Time) (model.Observation, error) {
	rejected := model.Observation{}
	if len(raw) > MaxLine {
		return rejected, Error("line_too_large")
	}
	fields, err := Object(raw)
	if err != nil {
		return rejected, err
	}
	str := func(name string) string { value, _ := fields[name].(string); return value }
	o := model.Observation{Adapter: "script", Provenance: "script", Observed: now, ID: str("id"), Run: str("run"), Attempt: str("attempt"), Actor: str("actor"), Parent: str("parent"), Traceparent: str("traceparent")}
	if stage, present := fields["stage"]; present {
		if str("op") != "start" {
			return rejected, Error("stage_not_allowed")
		}
		value, ok := stage.(string)
		if !ok || value == "" {
			return rejected, Error("invalid_stage")
		}
		if _, ok := cfg.Stages[value]; !ok {
			return rejected, Error("unknown_stage")
		}
		o.Stage = value
	}
	if !idPattern.MatchString(o.ID) || !idPattern.MatchString(o.Run) || !idPattern.MatchString(o.Attempt) {
		return rejected, Error("invalid_identity")
	}
	if !utcPattern.MatchString(str("at")) {
		return rejected, Error("invalid_timestamp")
	}
	o.At, err = time.Parse(time.RFC3339Nano, str("at"))
	// OTLP represents nanoseconds since the epoch as an unsigned 64-bit integer.
	if err != nil || o.At.Before(time.Unix(0, 0)) || o.At.After(time.Unix(18446744073, 709551615)) {
		return rejected, Error("invalid_timestamp")
	}
	allowed := []string{"id", "run", "attempt", "op", "at"}
	switch str("op") {
	case "start":
		o.Op = "attempt.start"
		allowed = append(allowed, "actor", "parent", "traceparent", "links", "stage")
		if !idPattern.MatchString(o.Actor) {
			return rejected, Error("invalid_actor")
		}
		if _, present := fields["parent"]; present && !idPattern.MatchString(o.Parent) {
			return rejected, Error("invalid_parent")
		}
		if o.Parent == o.Attempt {
			return rejected, Error("self_parent")
		}
		if _, present := fields["traceparent"]; present {
			if _, _, _, ok := TraceContext(o.Traceparent); !ok || o.Parent != "" {
				return rejected, Error("invalid_context")
			}
		}
	case "record":
		o.Op, o.Source = "record", str("source")
		allowed = append(allowed, "source", "data", "links")
		source, ok := cfg.Sources[o.Source]
		if !ok {
			return rejected, Error("unknown_source")
		}
		data, ok := fields["data"].(map[string]any)
		if !ok {
			return rejected, Error("invalid_data")
		}
		o.Data, err = cfg.ProjectData(o.Source, data)
		if err != nil {
			return rejected, err
		}
		o.Class = source.Class
	case "end":
		o.Op = "attempt.end"
	default:
		return rejected, Error("invalid_operation")
	}
	for name := range fields {
		if !slices.Contains(allowed, name) {
			return rejected, Error("unexpected_field")
		}
	}
	if value, present := fields["links"]; present {
		entries, ok := value.([]any)
		if !ok || len(entries) > 8 {
			return rejected, Error("invalid_links")
		}
		for _, entry := range entries {
			obj, ok := entry.(map[string]any)
			if !ok || len(obj) != 2 {
				return rejected, Error("invalid_link")
			}
			relation, _ := obj["relation"].(string)
			target, _ := obj["target"].(string)
			if !slices.Contains(cfg.Relationships, relation) {
				return rejected, Error("unknown_relation")
			}
			if !idPattern.MatchString(target) || target == o.Attempt {
				return rejected, Error("invalid_link_target")
			}
			link := model.Link{Relation: relation, Target: target}
			if slices.Contains(o.Links, link) {
				return rejected, Error("duplicate_link")
			}
			o.Links = append(o.Links, link)
		}
	}
	o.Fingerprint, _ = json.Marshal(fields)
	return o, nil
}
