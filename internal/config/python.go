package config

import (
	"fmt"
	"maps"
	"slices"
	"strings"
)

// Only SDK vocabulary is fixed. Field, function, actor, and source names
// belong to the recipe. Payload traversal is verified at the point of use.
type pythonSchema struct {
	cfg      *Config
	bindings object
}

func checkDelivery(raw any, cfg *Config) error {
	d := obj(raw)
	if d == nil {
		return invalid("type", "python.delivery", "expected a mapping")
	}
	if err := unknown(d, "python.delivery", "mode", "timeout_ms", "attempts", "retry_ms", "liveness_key"); err != nil {
		return err
	}
	if d["mode"] != "direct" && d["mode"] != "durable" {
		return invalid("type", "python.delivery.mode", "expected direct or durable")
	}
	for k, limit := range map[string]int{"timeout_ms": 10000, "attempts": 10, "retry_ms": 5000} {
		if v, ok := d[k]; ok {
			if n, ok := v.(int); !ok || n < 1 || n > limit {
				return invalid("type", "python.delivery."+k, fmt.Sprintf("expected an integer from 1 to %d", limit))
			}
		}
	}
	if v, ok := d["liveness_key"]; ok && (d["mode"] != "durable" || cfg.Keys[text(v)].Share != "export") {
		return invalid("reference", "python.delivery.liveness_key", "expected a declared exported identity in durable mode")
	}
	return nil
}

func text(v any) string       { s, _ := v.(string); return s }
func obj(v any) object        { m, _ := v.(object); return m }
func names(m object) []string { return slices.Sorted(maps.Keys(m)) }

func requireText(m object, path string, keys ...string) error {
	for _, k := range keys {
		if text(m[k]) == "" {
			return invalid("type", path+"."+k, "expected nonempty string")
		}
	}
	return nil
}

func selector(v any, rooted bool) bool {
	var parts []any
	switch val := v.(type) {
	case string:
		for _, s := range strings.Split(val, ".") {
			parts = append(parts, s)
		}
	case []any:
		parts = val
	}
	if len(parts) == 0 {
		return false
	}
	if rooted && !slices.Contains([]string{"args", "output", "error"}, text(parts[0])) {
		return false
	}
	for _, part := range parts {
		if n, ok := part.(int); ok && n >= 0 {
			continue
		}
		if text(part) == "" {
			return false
		}
	}
	return true
}

func conditions(raw any, path string) error {
	m := obj(raw)
	if m == nil {
		return invalid("type", path, "expected condition mapping")
	}
	for k := range m {
		if !selector(k, true) {
			return invalid("selector", path, "conditions must start with args, output or error")
		}
	}
	return nil
}

func (p pythonSchema) source(key string) (Source, map[string]Field) {
	name := key
	if src := text(obj(p.bindings[key])["source"]); src != "" {
		name = src
	}
	source := p.cfg.Sources[name]
	return source, p.cfg.Shapes[source.Shape].Fields
}

func wire(b object, k string) string {
	if n := text(obj(b["fields"])[k]); n != "" {
		return n
	}
	return k
}

func (p pythonSchema) binding(key string) error {
	path := "python.bindings." + key
	b := obj(p.bindings[key])
	if err := unknown(b, path, "source", "fields", "labels", "extract"); err != nil {
		return err
	}
	for _, k := range []string{"labels", "extract"} {
		if b[k] != nil && obj(b[k]) == nil {
			return invalid("type", path+"."+k, "expected mapping")
		}
	}
	src, fields := p.source(key)
	for _, k := range names(obj(b["labels"])) {
		labels := obj(obj(b["labels"])[k])
		f, ok := fields[wire(b, k)]
		if !ok || len(labels) == 0 {
			return invalid("reference", path+".labels."+k, "expected declared field and label mapping")
		}
		for _, val := range labels {
			if _, err := normalizeValue(f, val, path+".labels."+k); err != nil {
				return err
			}
		}
	}
	for _, k := range names(obj(b["extract"])) {
		where := path + ".extract." + k
		rule := obj(obj(b["extract"])[k])
		if err := unknown(rule, where, "path", "min", "present"); err != nil {
			return err
		}
		f := fields[wire(b, k)]
		if src.Class != "event" || (f.Type != "number" && f.Type != "integer") {
			return invalid("reference", where, "expected numeric event field")
		}
		parts, ok := rule["path"].([]any)
		if !ok {
			return invalid("selector", where+".path", "expected list of object keys")
		}
		for _, part := range parts {
			if text(part) == "" {
				return invalid("selector", where+".path", "expected nonempty object keys")
			}
		}
		if val := rule["min"]; val != nil {
			if _, err := normalizeValue(Field{Type: "number"}, val, where+".min"); err != nil {
				return err
			}
		}
		if val := rule["present"]; val != nil && fields[wire(b, text(val))].Type != "boolean" {
			return invalid("reference", where+".present", "expected boolean field")
		}
	}
	return nil
}

// Validate the final shape after aliases, constants, extraction and coverage
// flags. A selector may replace a same-name fallback constant.
func (p pythonSchema) projection(path, key, class string, r object, capture bool) error {
	src, shape := p.source(key)
	if key == "" || src.Class != class {
		return invalid("reference", path, "expected "+class+" source")
	}
	b := obj(p.bindings[key])
	fields, constants := obj(r["fields"]), obj(r["constants"])
	if r["fields"] != nil && fields == nil || r["constants"] != nil && constants == nil {
		return invalid("type", path, "expected field and constant mappings")
	}
	emitted := map[string]bool{}
	add := func(k string) error {
		dest := wire(b, k)
		if _, ok := shape[dest]; !ok || emitted[dest] {
			return invalid("reference", path+".fields."+k, "unknown or duplicate destination field")
		}
		emitted[dest] = true
		return nil
	}
	for _, k := range names(constants) {
		val := constants[k]
		if err := add(k); err != nil {
			return err
		}
		if labels := obj(obj(b["labels"])[k]); labels != nil {
			val = labels[text(val)]
		}
		if _, err := normalizeValue(shape[wire(b, k)], val, path+".constants."+k); err != nil {
			return err
		}
	}
	for _, k := range names(fields) {
		if !selector(fields[k], class == "event") {
			return invalid("selector", path+".fields."+k, "invalid field selector")
		}
		if _, fallback := constants[k]; !fallback {
			if err := add(k); err != nil {
				return err
			}
		}
	}
	if capture {
		extract := obj(b["extract"])
		if len(extract) == 0 {
			return invalid("reference", path+".capture", "expected extraction binding")
		}
		for _, k := range names(extract) {
			if err := add(k); err != nil {
				return err
			}
			if flag := text(obj(extract[k])["present"]); flag != "" {
				if err := add(flag); err != nil {
					return err
				}
			}
		}
	}
	for _, k := range slices.Sorted(maps.Keys(shape)) {
		if !shape[k].Optional && !emitted[k] {
			return invalid("required", path+".fields."+k, "required destination field has no producer")
		}
	}
	return nil
}

func (p pythonSchema) receipt(path string, s object) error {
	if err := requireText(s, path, "source", "format"); err != nil {
		return err
	}
	if !selector(s["from"], true) || len(obj(s["fields"])) == 0 {
		return invalid("selector", path, "expected receipt selector and field mapping")
	}
	allowed := []string{"source", "format", "from", "fields", "limit"}
	if raw := s["limit"]; raw != nil {
		if n, ok := raw.(int); !ok || n <= 0 {
			return invalid("type", path+".limit", "expected positive integer")
		}
	}
	switch text(s["format"]) {
	case "json", "jsonl":
		allowed = append(allowed, "owner")
		if s["owner"] != nil && !selector(s["owner"], false) {
			return invalid("selector", path+".owner", "expected owner selector")
		}
	case "key_value_block":
		allowed = append(allowed, "header", "separator", "trailer")
		if strings.Index(text(s["header"]), "{actor}") <= 0 || text(s["separator"]) == "" || s["trailer"] != nil && text(s["trailer"]) == "" {
			return invalid("receipt", path, "expected header prefix with {actor} and a separator")
		}
	default:
		return invalid("receipt", path+".format", "expected json, jsonl or key_value_block")
	}
	if err := unknown(s, path, allowed...); err != nil {
		return err
	}
	return p.projection(path, text(s["source"]), "receipt", s, false)
}

func (p pythonSchema) rule(path string, r object, run bool) error {
	if err := unknown(r, path, "on", "when", "start", "end", "receipt", "fields", "constants", "event", "capture"); err != nil {
		return err
	}
	if v := r["on"]; v != nil && !slices.Contains([]string{"return", "raise", "always"}, text(v)) {
		return invalid("trigger", path+".on", "expected return, raise or always")
	}
	if r["when"] != nil {
		if err := conditions(r["when"], path+".when"); err != nil {
			return err
		}
	}
	if r["start"] != nil {
		if !run || r["end"] != nil || r["event"] != nil || r["capture"] != nil || r["receipt"] != nil || r["fields"] != nil || r["constants"] != nil {
			return invalid("rule", path, "start requires a standalone run rule")
		}
		start := obj(r["start"])
		where := path + ".start"
		if err := unknown(start, where, "actor", "id", "deny"); err != nil {
			return err
		}
		if !selector(start["actor"], true) || !selector(start["id"], true) {
			return invalid("selector", where, "expected actor and id selectors")
		}
		if start["deny"] == nil {
			return nil
		}
		deny := obj(start["deny"])
		where += ".deny"
		if err := unknown(deny, where, "when", "container", "event", "fields", "constants"); err != nil {
			return err
		}
		if len(obj(deny["when"])) == 0 || text(deny["container"]) == "" {
			return invalid("rule", where, "expected container and denial conditions")
		}
		if err := conditions(deny["when"], where+".when"); err != nil {
			return err
		}
		return p.projection(where, text(deny["event"]), "event", deny, false)
	}
	if r["end"] != nil && (!run || !selector(r["end"], true)) {
		return invalid("rule", path+".end", "expected run target and identity selector")
	}
	if r["event"] != nil && r["capture"] != nil {
		return invalid("conflict", path, "choose event or capture")
	}
	if r["receipt"] != nil {
		if err := p.receipt(path+".receipt", obj(r["receipt"])); err != nil {
			return err
		}
	}
	for _, k := range []string{"event", "capture"} {
		if r[k] != nil {
			return p.projection(path, text(r[k]), "event", r, k == "capture")
		}
	}
	if r["fields"] != nil || r["constants"] != nil || r["end"] == nil && r["receipt"] == nil {
		return invalid("rule", path, "expected a recording action")
	}
	return nil
}
func (p pythonSchema) command(path string, c object) error {
	if err := unknown(c, path, "executable", "requires", "actor", "actor_argument", "actors", "max_output", "capture", "facts", "exit", "exit_field"); err != nil {
		return err
	}
	if err := requireText(c, path, "executable", "actor"); err != nil {
		return err
	}
	if v := c["requires"]; v != nil {
		args, ok := v.([]any)
		if !ok {
			return invalid("type", path+".requires", "expected argument list")
		}
		for _, arg := range args {
			if text(arg) == "" {
				return invalid("type", path+".requires", "expected strings")
			}
		}
	}
	if c["actor_argument"] != nil || c["actors"] != nil {
		actors := obj(c["actors"])
		if text(c["actor_argument"]) == "" || len(actors) == 0 {
			return invalid("required", path, "expected actor_argument and actors")
		}
		for _, v := range actors {
			if text(v) == "" {
				return invalid("type", path+".actors", "expected actor names")
			}
		}
	}
	if v := c["max_output"]; v != nil {
		if n, ok := v.(int); !ok || n <= 0 {
			return invalid("type", path+".max_output", "expected positive integer")
		}
	}
	if c["capture"] != nil || c["facts"] != nil || c["max_output"] != nil {
		r := object{"constants": c["facts"]}
		if err := p.projection(path, text(c["capture"]), "event", r, true); err != nil {
			return err
		}
	}
	if c["exit"] != nil || c["exit_field"] != nil {
		if err := requireText(c, path, "exit", "exit_field"); err != nil {
			return err
		}
		return p.projection(path, text(c["exit"]), "event", object{"constants": object{text(c["exit_field"]): 0}}, false)
	}
	return nil
}

func checkPythonReferences(py, bindings, intervals object, cfg *Config) error {
	p := pythonSchema{cfg, bindings}
	for _, key := range names(bindings) {
		if err := p.binding(key); err != nil {
			return err
		}
	}
	lineage := obj(py["lineage"])
	if lineage != nil {
		if err := unknown(lineage, "python.lineage", "keys", "labels", "checkpoint", "resume_field"); err != nil {
			return err
		}
		keys, _ := lineage["keys"].([]any)
		labels, _ := lineage["labels"].([]any)
		if len(keys) != 4 || len(labels) != 3 {
			return invalid("lineage", "python.lineage", "expected four keys and three labels")
		}
		for _, group := range [][]any{keys, labels} {
			seen := map[string]bool{}
			for _, value := range group {
				key := text(value)
				if key == "" || seen[key] {
					return invalid("lineage", "python.lineage", "expected distinct nonempty names")
				}
				seen[key] = true
			}
		}
		for _, value := range keys {
			if _, ok := cfg.Keys[text(value)]; !ok {
				return invalid("reference", "python.lineage.keys", "unknown identity")
			}
		}
	}
	functions := obj(py["functions"])
	for _, key := range names(functions) {
		path := "python.functions." + key
		fn := obj(functions[key])
		if err := unknown(fn, path, "actor", "stage", "rules", "target"); err != nil {
			return err
		}
		rules, _ := fn["rules"].([]any)
		if fn == nil || fn["rules"] != nil && rules == nil {
			return invalid("type", path, "expected function with optional rule list")
		}
		if raw := fn["stage"]; raw != nil {
			if _, ok := cfg.Stages[text(raw)]; !ok {
				return invalid("reference", path+".stage", "unknown stage")
			}
		}
		target := text(fn["target"])
		if fn["target"] != nil && target != "run" && target != "call" {
			return invalid("target", path+".target", "expected call or run")
		}
		if target == "run" && (fn["actor"] != nil || fn["stage"] != nil || len(rules) == 0) {
			return invalid("rule", path, "run callbacks require rules and inherit the actor and stage")
		}
		if fn["actor"] != nil && text(fn["actor"]) == "" {
			return invalid("type", path+".actor", "expected actor name")
		}
		for i, raw := range rules {
			if err := p.rule(fmt.Sprintf("%s.rules[%d]", path, i), obj(raw), target == "run"); err != nil {
				return err
			}
		}
	}
	runs := obj(py["runs"])
	for _, key := range names(runs) {
		path := "python.runs." + key
		run := obj(runs[key])
		if err := unknown(run, path, "scope", "keys", "interval", "identity", "ticket_env", "parent_env", "requested_env"); err != nil {
			return err
		}
		if run == nil {
			return invalid("type", path, "expected mapping")
		}
		if run["interval"] != nil || run["identity"] != nil || run["ticket_env"] != nil {
			if intervals[text(run["interval"])] == nil || text(run["identity"]) == "" || text(run["ticket_env"]) == "" {
				return invalid("reference", path, "expected a valid interval handoff")
			}
		}
		if run["scope"] != nil {
			scope, _ := run["scope"].([]any)
			if len(scope) == 0 || lineage == nil {
				return invalid("reference", path+".scope", "expected scope list and lineage")
			}
			for _, arg := range scope {
				if text(arg) == "" {
					return invalid("type", path+".scope", "expected argument names")
				}
			}
			if err := requireText(lineage, "python.lineage", "checkpoint", "resume_field"); err != nil {
				return err
			}
		}
		if run["keys"] != nil {
			m := obj(run["keys"])
			if m == nil {
				return invalid("type", path+".keys", "expected mapping")
			}
			for k, v := range m {
				if _, ok := cfg.Keys[k]; !ok || text(v) == "" {
					return invalid("reference", path+".keys", "expected declared identity and argument")
				}
			}
		}
	}
	commands, _ := py["commands"].([]any)
	for i, raw := range commands {
		if err := p.command(fmt.Sprintf("python.commands[%d]", i), obj(raw)); err != nil {
			return err
		}
	}
	return nil
}
