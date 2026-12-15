package config

import (
	"maps"
	"slices"
	"strings"
)

func (c *compiler) lower(name string, spec object) error {
	kind, _ := spec["kind"].(string)
	delete(spec, "kind")
	switch kind {
	case "identity":
		return put(section(c.core, "keys"), name, spec)
	case "stage":
		return put(section(c.core, "stages"), name, spec)
	case "interval":
		if err := unknown(spec, name, "actor", "key", "identity", "start", "end", "category", "duration", "clear", "handoff"); err != nil {
			return err
		}
		return put(section(section(c.extras, "python"), "intervals"), name, spec)
	case "counter", "histogram":
		if err := unknown(spec, name, "from", "unit", "bounds", "by", "share", "when"); err != nil {
			return err
		}
		from, _ := spec["from"].(string)
		delete(spec, "from")
		src, field, _ := strings.Cut(from, ".")
		if strings.HasPrefix(field, "output.") {
			// A selected numeric function result. Never materialize the entire response.
			field = strings.TrimPrefix(field, "output.")
			if spec["share"] != "export" || !identRE.MatchString(src) || !identRE.MatchString(field) {
				return invalid("projection", name, "declare share: export and a simple function.output.field path")
			}
			if err := c.lower(src, object{"kind": "event", "fields": object{field: "number"}, "share": "export"}); err != nil {
				return err
			}
			rule := object{"event": src, "fields": object{field: "output." + field}}
			if spec["when"] != nil {
				rule["when"] = spec["when"]
			}
			delete(spec, "share")
			delete(spec, "when")
			if err := put(section(section(c.extras, "python"), "functions"), src, object{"rules": []any{rule}}); err != nil {
				return err
			}
		} else if spec["share"] != nil || spec["when"] != nil {
			return invalid("projection", name, "use share or when only for a function output selector")
		}
		if src == "" || strings.HasSuffix(from, ".") {
			return invalid("reference", name, "expected source or source.field")
		}
		spec["source"] = src
		spec["kind"] = kind
		if field != "" {
			spec["field"] = field
		}
		if spec["unit"] == nil {
			spec["unit"] = "1"
		}
		return put(section(c.core, "measures"), name, spec)
	case "receipt", "evidence", "event":
		if err := unknown(spec, name, "shape", "share", "fields", "bind"); err != nil {
			return err
		}
		shape := name
		if v, ok := spec["shape"]; ok {
			shape, _ = v.(string)
		}
		if share, ok := spec["share"]; ok && share != "local" && share != "export" {
			return invalid("share", name, "expected local or export")
		}
		if raw, ok := spec["fields"]; ok {
			fields, ok := raw.(object)
			if !ok {
				return invalid("type", name, "expected field map")
			}
			for _, k := range slices.Sorted(maps.Keys(fields)) {
				var f object
				switch v := fields[k].(type) {
				case string:
					f = object{"type": v}
				case []any:
					f = object{"type": "string", "values": v}
				case object:
					f = v
				default:
					return invalid("type", name+"."+k, "expected type, enum or field declaration")
				}
				if spec["share"] != nil && f["share"] == nil {
					f["share"] = spec["share"]
				}
				fields[k] = f
			}
			if err := put(section(c.core, "shapes"), shape, object{"fields": fields}); err != nil {
				return err
			}
		} else if spec["share"] != nil || spec["shape"] == nil {
			return invalid("shape", name, "provide fields or reference an existing shape")
		}
		if err := put(section(c.core, "sources"), name, object{"shape": shape, "class": kind}); err != nil {
			return err
		}
		if bind, ok := spec["bind"]; ok {
			if kind != "receipt" {
				return invalid("bind", name, "only receipts may bind to host actors")
			}
			return c.bindActors(name, bind)
		}
		return nil
	default:
		return invalid("kind", name, "unsupported observation kind")
	}
}

// Explicit prefix groups compact host aliases without wildcard matching.
func (c *compiler) bindActors(name string, raw any) error {
	spec, ok := raw.(object)
	if !ok {
		return invalid("bind", name, "expected host and actor groups")
	}
	if err := unknown(spec, name, "host", "actors", "aliases_to"); err != nil {
		return err
	}
	host, _ := spec["host"].(string)
	groups, _ := spec["actors"].(object)
	if host == "" || len(groups) == 0 {
		return invalid("bind", name, "expected host and actor groups")
	}
	hosts := section(c.core, "hosts")
	if hosts[host] != nil {
		if _, ok := hosts[host].(object); !ok {
			return invalid("host", host, "expected host mapping")
		}
	}
	aliases, receipts := object{}, object{}
	for _, prefix := range slices.Sorted(maps.Keys(groups)) {
		names, _ := groups[prefix].([]any)
		if len(names) == 0 {
			return invalid("bind", name, "empty or invalid actor list")
		}
		for _, n := range names {
			actor, _ := n.(string)
			if actor == "" {
				return invalid("bind", name, "expected actor name")
			}
			if err := put(receipts, prefix+actor, name); err != nil {
				return err
			}
			aliases[prefix+actor] = actor
		}
	}
	if dst, ok := spec["aliases_to"]; ok {
		path, _ := dst.(string)
		ext, key, _ := strings.Cut(path, ".")
		if !identRE.MatchString(ext) || !identRE.MatchString(key) || reservedSection(ext) {
			return invalid("bind", name, "expected extension.field")
		}
		if err := merge(section(c.extras, ext), key, aliases); err != nil {
			return err
		}
	}
	return merge(section(hosts, host), "receipts", receipts)
}

func checkBindings(doc object, cfg *Config) error {
	raw, exists := doc["python"]
	if !exists {
		return nil
	}
	py, ok := raw.(object)
	if !ok {
		return invalid("type", "python", "expected a mapping")
	}
	if err := unknown(py, "python", "functions", "runs", "bindings", "intervals", "lineage", "commands", "delivery"); err != nil {
		return err
	}
	if raw, ok := py["delivery"]; ok {
		if err := checkDelivery(raw, cfg); err != nil {
			return err
		}
	}
	for _, k := range []string{"functions", "runs", "bindings", "intervals", "lineage"} {
		if _, ok := py[k].(object); py[k] != nil && !ok {
			return invalid("type", "python."+k, "expected mapping")
		}
	}
	if _, ok := py["commands"].([]any); py["commands"] != nil && !ok {
		return invalid("type", "python.commands", "expected command list")
	}
	bindings, _ := py["bindings"].(object)
	for _, key := range slices.Sorted(maps.Keys(bindings)) {
		b, _ := bindings[key].(object)
		name := key
		if b["source"] != nil {
			name, _ = b["source"].(string)
		}
		src, ok := cfg.Sources[name]
		if b == nil || !ok {
			return invalid("reference", "python.bindings."+key, "unknown binding source")
		}
		fields, _ := b["fields"].(object)
		if b["fields"] != nil && fields == nil {
			return invalid("type", "python.bindings."+key, "expected field mapping")
		}
		for _, v := range fields {
			target, _ := v.(string)
			if _, ok := cfg.Shapes[src.Shape].Fields[target]; !ok {
				return invalid("reference", "python.bindings."+key, "unknown binding field")
			}
		}
	}
	intervals, _ := py["intervals"].(object)
	if err := checkPythonReferences(py, bindings, intervals, cfg); err != nil {
		return err
	}
	for _, name := range slices.Sorted(maps.Keys(intervals)) {
		m, _ := intervals[name].(object)
		if err := unknown(m, "python.intervals."+name, "actor", "key", "identity", "start", "end", "category", "duration", "clear", "handoff"); err != nil {
			return err
		}
		if raw, exists := m["clear"]; exists {
			keys, ok := raw.([]any)
			if !ok {
				return invalid("type", name+".clear", "expected list of declared keys")
			}
			for _, item := range keys {
				key, _ := item.(string)
				if _, exists := cfg.Keys[key]; !exists {
					return invalid("reference", name+".clear", "unknown key")
				}
			}
		}
		for _, k := range []string{"identity", "key", "start", "end", "actor", "category", "duration", "handoff"} {
			v, _ := m[k].(string)
			if v == "" {
				return invalid("interval", name+"."+k, "missing interval option")
			}
			if k == "identity" || k == "key" {
				if _, ok := cfg.Keys[v]; !ok || m["identity"] == v && m["key"] == v {
					return invalid("reference", name+"."+k, "expected different declared keys")
				}
			}
			if k == "start" || k == "end" {
				b, _ := bindings[v].(object)
				if b["source"] != nil {
					v, _ = b["source"].(string)
				}
				src := cfg.Sources[v]
				if src.Class != "event" {
					return invalid("reference", name+"."+k, "expected an event source")
				}
				fields, _ := b["fields"].(object)
				for _, field := range []string{"category", "duration"} {
					if k == "start" && field == "duration" {
						continue
					}
					target, _ := m[field].(string)
					if to, ok := fields[target].(string); ok {
						target = to
					}
					f, ok := cfg.Shapes[src.Shape].Fields[target]
					if !ok || field == "duration" && f.Type != "number" && f.Type != "integer" {
						return invalid("reference", name+"."+field, "invalid interval field")
					}
				}
			}
		}
	}
	return nil
}
