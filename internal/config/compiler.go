package config

import (
	"embed"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

//go:embed modules/*.yaml
var bundled embed.FS

type object = map[string]any

// Recipe is the expanded, portable JSON document shared by the engine and adapters.
type Recipe struct {
	Document object
	Modules  []string
	Engine   *Config
}

type compiler struct {
	root         *os.Root
	core, extras object
	modules      []string
	active       map[string]bool
	budget       int
}

func compact(root *yaml.Node) bool {
	for i, k := range root.Content[0].Content {
		if i%2 == 0 {
			switch k.Value {
			case "observe", "modules", "observations", "export", "python", "extensions", "parameters":
				return true
			}
		}
	}
	return false
}

func readRecipe(f *os.File) (*yaml.Node, error) {
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, invalid("read", "$", "expected a regular file")
	}
	b, err := io.ReadAll(io.LimitReader(f, maxConfigBytes+1))
	if err != nil {
		return nil, invalid("read", "$", "cannot read recipe")
	}
	return document(b)
}

func Expand(path string) (*Recipe, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, invalid("read", "$", "cannot open recipe")
	}
	n, err := readRecipe(f)
	if err != nil {
		return nil, err
	}
	r, _, err := compile(n, path)
	return r, err
}

func mapping(n *yaml.Node) (object, error) {
	if err := portableValues(n); err != nil {
		return nil, err
	}
	var m object
	if err := n.Decode(&m); err != nil {
		return nil, invalid("yaml", "$", "expected a mapping")
	}
	return m, nil
}

// Compact documents cross a JSON boundary. Reject implicit YAML conversions
// (e.g. dates and binary payloads) that would change data after expansion.
func portableValues(n *yaml.Node) error {
	if n.Kind == yaml.ScalarNode {
		switch n.Tag {
		case "!!str", "!!int", "!!float", "!!bool":
		default:
			return invalid("type", "$", "expected a JSON-compatible scalar, quote literal strings")
		}
	}
	for _, ch := range n.Content {
		if err := portableValues(ch); err != nil {
			return err
		}
	}
	return nil
}

func compile(n *yaml.Node, path string) (*Recipe, *Config, error) {
	m, err := mapping(n)
	if err != nil {
		return nil, nil, err
	}
	c := compiler{core: object{}, extras: object{}, active: map[string]bool{}, budget: 4 * maxConfigBytes}
	if !compact(n) {
		cfg, err := parseCore(n)
		return &Recipe{Document: object{"observe": m}, Engine: cfg}, cfg, err
	}
	if obs, ok := m["observe"]; ok {
		core, ok := obs.(object)
		if !ok {
			return nil, nil, invalid("recipe", "observe", "expected engine configuration")
		}
		for _, k := range slices.Sorted(maps.Keys(m)) {
			if k != "observe" && k != "python" && reservedSection(k) {
				return nil, nil, invalid("conflict", k, "cannot mix expanded and compact formats")
			}
		}
		c.core = core
		delete(m, "observe")
		c.extras = m
	} else {
		if path != "" && m["modules"] != nil {
			c.root, err = os.OpenRoot(filepath.Dir(path))
			if err != nil {
				return nil, nil, invalid("read", "modules", "cannot open recipe directory")
			}
			defer c.root.Close()
		}
		if err := c.add(m, ".", nil, 0); err != nil {
			return nil, nil, err
		}
		if c.core["exporter"] == nil {
			c.core["exporter"] = object{"protocol": "otlp-http-protobuf", "endpoint_env": "NODRAIL_OTLP_ENDPOINT"}
		}
	}
	r := &Recipe{Document: c.extras, Modules: c.modules}
	r.Document["observe"] = c.core
	b, err := json.Marshal(r.Document)
	if err != nil || len(b)+1 > maxConfigBytes {
		return nil, nil, invalid("size_limit", "$", "expanded recipe exceeds limits")
	}
	core, err := yaml.Marshal(c.core)
	if err != nil {
		return nil, nil, invalid("yaml", "observe", "unsupported engine value")
	}
	dn, err := document(core)
	if err != nil {
		return nil, nil, err
	}
	cfg, err := parseCore(dn)
	if err != nil {
		return nil, nil, err
	}
	if err = checkBindings(c.extras, cfg); err != nil {
		return nil, nil, err
	}
	cfg.composed = len(c.modules) > 0
	r.Engine = cfg
	return r, cfg, nil
}

func unknown(m object, path string, keys ...string) error {
	for _, k := range slices.Sorted(maps.Keys(m)) {
		if !slices.Contains(keys, k) {
			return invalid("unknown_or_invalid", path+"."+k, "unexpected option")
		}
	}
	return nil
}

func put(dst object, key string, value any) error {
	if _, exists := dst[key]; exists {
		return invalid("conflict", key, "duplicate declaration")
	}
	dst[key] = value
	return nil
}

func section(dst object, key string) object {
	if dst[key] == nil {
		dst[key] = object{}
	}
	return dst[key].(object)
}

func merge(dst object, key string, value any) error {
	m, ok := value.(object)
	if !ok {
		return invalid("type", key, "expected a mapping")
	}
	if prev := dst[key]; prev != nil {
		if _, ok := prev.(object); !ok {
			return invalid("conflict", key, "incompatible declarations")
		}
	}
	for _, k := range slices.Sorted(maps.Keys(m)) {
		if err := put(section(dst, key), k, m[k]); err != nil {
			return err
		}
	}
	return nil
}

func (c *compiler) add(m object, dir string, params object, depth int) error {
	if depth > 12 {
		return invalid("depth_limit", "modules", "too many nested modules")
	}
	defaults, _ := m["parameters"].(object)
	// A list declares required inputs. A mapping supplies typed defaults.
	if names, ok := m["parameters"].([]any); ok {
		defaults = object{}
		for _, raw := range names {
			name, ok := raw.(string)
			if !ok || name == "" || params[name] == nil {
				return invalid("parameter", name, "missing or invalid required input")
			}
			if err := put(defaults, name, params[name]); err != nil {
				return err
			}
		}
	}
	if m["parameters"] != nil && defaults == nil {
		return invalid("type", "parameters", "expected defaults or required names")
	}
	if err := unknown(params, "with", slices.Collect(maps.Keys(defaults))...); err != nil {
		return err
	}
	for k, v := range params {
		defaults[k] = v
	}
	delete(m, "parameters")
	if len(defaults) > 0 || depth > 0 || m["modules"] != nil || m["observations"] != nil {
		expanded, err := c.substitute(m, defaults)
		if err != nil {
			return err
		}
		m = expanded.(object)
	}
	if raw, ok := m["modules"]; ok {
		imports, ok := raw.([]any)
		if !ok {
			return invalid("type", "modules", "expected a list")
		}
		for _, item := range imports {
			if err := c.include(item, dir, depth); err != nil {
				return err
			}
		}
	}
	for _, k := range slices.Sorted(maps.Keys(m)) {
		v := m[k]
		switch k {
		case "modules", "observations":
			continue
		case "version", "project", "exporter", "export", "projection", "limits", "revision_env":
			if depth != 0 {
				return invalid("module_scope", k, "only the root can set this option")
			}
			if k == "export" {
				ex, ok := v.(object)
				if !ok || len(ex) != 1 || ex["otlp"] == nil {
					return invalid("type", "export", "expected otlp environment variable name")
				}
				k = "exporter"
				v = object{"protocol": "otlp-http-protobuf", "endpoint_env": ex["otlp"]}
			}
			if err := put(c.core, k, v); err != nil {
				return err
			}
		case "relationships":
			rels, ok := v.([]any)
			if !ok {
				return invalid("type", k, "expected a list")
			}
			old, _ := c.core[k].([]any)
			c.core[k] = append(old, rels...)
		case "hosts":
			// A receipt module may already have contributed bindings for
			// this host. Compose disjoint options, never override a binding.
			hosts, ok := v.(object)
			if !ok {
				return invalid("type", k, "expected a mapping")
			}
			dst := section(c.core, k)
			for _, name := range slices.Sorted(maps.Keys(hosts)) {
				if _, exists := dst[name]; !exists {
					dst[name] = hosts[name]
				} else if err := merge(dst, name, hosts[name]); err != nil {
					return err
				}
			}
		case "shapes", "sources", "measures", "stages", "keys":
			if err := merge(c.core, k, v); err != nil {
				return err
			}
		case "extensions":
			ext, ok := v.(object)
			if !ok {
				return invalid("type", k, "expected mapping")
			}
			for _, name := range slices.Sorted(maps.Keys(ext)) {
				if reservedSection(name) {
					return invalid("conflict", name, "reserved recipe section")
				}
				if _, ok := ext[name].(object); !ok {
					return invalid("type", name, "expected extension mapping")
				}
				if err := put(c.extras, name, ext[name]); err != nil {
					return err
				}
			}
		case "python":
			py, ok := v.(object)
			if !ok {
				return invalid("type", k, "expected mapping")
			}
			for _, name := range slices.Sorted(maps.Keys(py)) {
				p := section(c.extras, k)
				switch name {
				case "bindings", "intervals", "functions", "runs":
					if err := merge(p, name, py[name]); err != nil {
						return err
					}
				case "lineage", "commands", "delivery":
					if err := put(p, name, py[name]); err != nil {
						return err
					}
				default:
					return invalid("unknown_or_invalid", "python."+name, "unknown adapter section")
				}
			}
		default:
			return invalid("unknown_or_invalid", k, "unknown recipe section")
		}
	}
	if raw, ok := m["observations"]; ok {
		obs, ok := raw.(object)
		if !ok {
			return invalid("type", "observations", "expected a mapping")
		}
		for _, name := range slices.Sorted(maps.Keys(obs)) {
			spec, ok := obs[name].(object)
			if !ok {
				return invalid("type", "observations."+name, "expected mapping")
			}
			if err := c.lower(name, spec); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *compiler) include(item any, dir string, depth int) error {
	name, ok := item.(string)
	var params object
	if !ok {
		m, ok := item.(object)
		if !ok {
			return invalid("module", "modules", "expected name or use and with")
		}
		if err := unknown(m, "modules", "use", "with"); err != nil {
			return err
		}
		name, _ = m["use"].(string)
		params, _ = m["with"].(object)
		if m["with"] != nil && params == nil {
			return invalid("module", "with", "expected mapping")
		}
	}
	if len(c.modules) >= 64 {
		return invalid("count_limit", "modules", "at most 64 imports")
	}
	var n *yaml.Node
	var err error
	if strings.HasPrefix(name, "./") || strings.HasPrefix(name, "../") {
		name = filepath.Join(dir, name)
		if c.root == nil || !filepath.IsLocal(name) || !(strings.HasSuffix(name, ".yaml") || strings.HasSuffix(name, ".yml")) {
			return invalid("module", "modules", "expected a local YAML file under the root recipe directory")
		}
		f, e := c.root.Open(name)
		if e != nil {
			return invalid("module", name, "cannot open local module")
		}
		n, err = readRecipe(f)
		dir = filepath.Dir(name)
	} else {
		if name == "" || strings.ContainsAny(name, "/\\.") {
			return invalid("module", "modules", "only built-ins and relative YAML files are supported")
		}
		b, e := bundled.ReadFile("modules/" + name + ".yaml")
		if e != nil {
			return invalid("module", name, "unknown bundled module")
		}
		n, err = document(b)
	}
	if err != nil {
		return err
	}
	if c.active[name] {
		return invalid("cycle", name, "recursive module")
	}
	c.active[name] = true
	defer delete(c.active, name)
	c.modules = append(c.modules, name)
	module, err := mapping(n)
	if err != nil {
		return err
	}
	if err = c.add(module, dir, params, depth+1); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	return nil
}

// Substitute entire, typed values only. No shell, expression or environment evaluation.
func (c *compiler) substitute(v any, params object) (any, error) {
	if c.budget < 0 {
		return nil, invalid("size_limit", "modules", "expansion budget exceeded")
	}
	c.budget -= 4
	switch x := v.(type) {
	case string:
		c.budget -= len(x)
		if strings.HasPrefix(x, "{{") && strings.HasSuffix(x, "}}") {
			k := x[2 : len(x)-2]
			value, ok := params[k]
			if !ok {
				return nil, invalid("parameter", k, "missing module parameter")
			}
			raw, err := json.Marshal(value)
			if err != nil || len(raw) > c.budget {
				return nil, invalid("size_limit", "modules", "parameter expansion exceeds limit")
			}
			c.budget -= len(raw)
			// Each use gets an independent tree, including numeric types.
			return cloneValue(value), nil
		}
	case []any:
		list := make([]any, 0, len(x))
		for _, val := range x {
			if s, ok := val.(string); ok && strings.HasPrefix(s, "{{...") && strings.HasSuffix(s, "}}") {
				v, err := c.substitute("{{"+s[5:], params)
				if err != nil {
					return nil, err
				}
				items, ok := v.([]any)
				if !ok {
					return nil, invalid("parameter", "parameters", "only lists can be spread")
				}
				list = append(list, items...)
				continue
			}
			z, err := c.substitute(val, params)
			if err != nil {
				return nil, err
			}
			list = append(list, z)
		}
		return list, nil
	case object:
		result := object{}
		for _, k := range slices.Sorted(maps.Keys(x)) {
			key, err := c.substitute(k, params)
			if err != nil {
				return nil, err
			}
			name, ok := key.(string)
			if !ok {
				return nil, invalid("parameter", k, "expected a string key")
			}
			value, err := c.substitute(x[k], params)
			if err != nil {
				return nil, err
			}
			if err = put(result, name, value); err != nil {
				return nil, err
			}
		}
		return result, nil
	}
	return v, nil
}

func reservedSection(name string) bool {
	switch name {
	case "observe", "python", "version", "project", "modules", "parameters", "observations", "extensions", "export",
		"hosts", "stages", "projection", "limits", "exporter", "revision_env", "relationships", "keys", "shapes", "measures", "sources":
		return true
	}
	return false
}

func cloneValue(v any) any {
	switch x := v.(type) {
	case []any:
		a := make([]any, len(x))
		for i, y := range x {
			a[i] = cloneValue(y)
		}
		return a
	case object:
		m := object{}
		for k, y := range x {
			m[k] = cloneValue(y)
		}
		return m
	}
	return v
}
