package config

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/netip"
	"net/url"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

const maxConfigBytes = 256 << 10

type Config struct {
	sourceHash [32]byte
	composed   bool
	Version    int    `yaml:"version"`
	Project    string `yaml:"project"`
	Exporter   struct {
		Protocol    string `yaml:"protocol"`
		EndpointEnv string `yaml:"endpoint_env"`
	} `yaml:"exporter"`
	Projection struct {
		Names bool `yaml:"names"`
		// Omit the zero values from the store generation of existing recipes.
		Failures  bool `yaml:"failures" json:",omitempty"`
		NativeIDs bool `yaml:"native_ids" json:",omitempty"`
		Usage     bool `yaml:"usage" json:",omitempty"`
	} `yaml:"projection"`
	Keys          map[string]Key     `yaml:"keys"`
	RevisionEnv   string             `yaml:"revision_env"`
	Hosts         map[string]Host    `yaml:"hosts"`
	Shapes        map[string]Shape   `yaml:"shapes"`
	Sources       map[string]Source  `yaml:"sources"`
	Relationships []string           `yaml:"relationships"`
	Measures      map[string]Measure `yaml:"measures"`
	Stages        map[string]Stage   `yaml:"stages" json:",omitempty"`
	Limits        Limits             `yaml:"limits"`
}
type Stage struct {
	Start *StageStart `yaml:"start"`
}
type StageStart struct {
	Agent string `yaml:"agent"`
	Tool  string `yaml:"tool"`
	Skill string `yaml:"skill"`
}
type Key struct {
	Env   string `yaml:"env"`
	Share string `yaml:"share"`
}
type Host struct {
	// Omit the zero value from the store generation of existing recipes.
	Continuations string            `yaml:"continuations" json:",omitempty"`
	Receipts      map[string]string `yaml:"receipts"`
	Usage         *Usage            `yaml:"usage"`
}
type Usage struct {
	Source string            `yaml:"source"`
	Fields map[string]string `yaml:"fields"`
}
type Shape struct {
	Fields map[string]Field `yaml:"fields"`
}
type Field struct {
	Type     string   `yaml:"type"`
	Optional bool     `yaml:"optional"`
	Share    string   `yaml:"share"`
	Values   []string `yaml:"values"`
}
type Source struct {
	Shape string `yaml:"shape"`
	Class string `yaml:"class"`
}
type Measure struct {
	Source string    `yaml:"source"`
	Kind   string    `yaml:"kind"`
	Unit   string    `yaml:"unit"`
	Field  string    `yaml:"field"`
	Bounds []float64 `yaml:"bounds"`
	By     []string  `yaml:"by"`
}
type Limits struct {
	QueueBytes  int `yaml:"queue_bytes"`
	QueueItems  int `yaml:"queue_items"`
	TTLSeconds  int `yaml:"ttl_seconds"`
	ActiveItems int `yaml:"active_items"`
	MaxAttempts int `yaml:"max_attempts"`
	LockMS      int `yaml:"lock_ms"`
}

type ValidationError struct{ Code, Path, Message string }

func (e *ValidationError) Error() string {
	return fmt.Sprintf("%s at %s: %s", e.Code, e.Path, e.Message)
}
func invalid(code, path, msg string) error {
	return &ValidationError{Code: code, Path: path, Message: msg}
}

// UsageMetric is the counter that projection.usage exports.
const UsageMetric = "nodrail.usage.tokens"

var identRE = regexp.MustCompile(`^[a-z][a-z0-9_]{0,62}$`)
var envRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
var instrumentRE = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_.\-/]{0,254}$`)
var externalNameRE = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
var usageSegmentRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

func validUsagePath(path string) bool {
	if len(path) == 0 || len(path) > 128 {
		return false
	}
	parts := strings.Split(path, ".")
	if len(parts) > 8 {
		return false
	}
	for _, part := range parts {
		if !usageSegmentRE.MatchString(part) {
			return false
		}
	}
	return true
}

func Load(path string) (*Config, error) {
	return load(path, nil)
}

// Reload checks the bounded file contents, even if its size and timestamp
// haven't changed. Callers must treat the original configuration as immutable.
func (c *Config) Reload(path string) (*Config, error) {
	return load(path, c)
}

func load(path string, previous *Config) (*Config, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, invalid("read", "$", "cannot read configuration")
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxConfigBytes+1))
	if err != nil {
		return nil, invalid("read", "$", "cannot read configuration")
	}
	digest := sha256.Sum256(b)
	if previous != nil && previous.sourceHash == digest {
		return previous, nil
	}
	cfg, err := parseAt(b, path)
	if err != nil {
		return nil, err
	}
	// A root digest alone cannot establish that its imports are unchanged.
	if !cfg.composed {
		cfg.sourceHash = digest
	}
	return cfg, nil
}

func Parse(b []byte) (*Config, error) {
	return parseAt(b, "")
}

func parseAt(b []byte, path string) (*Config, error) {
	root, err := document(b)
	if err != nil {
		return nil, err
	}
	if compact(root) {
		_, cfg, err := compile(root, path)
		return cfg, err
	}
	return parseCore(root)
}

func document(b []byte) (*yaml.Node, error) {
	if len(b) > maxConfigBytes {
		return nil, invalid("size_limit", "$", "configuration exceeds 256 KiB")
	}
	dec := yaml.NewDecoder(bytes.NewReader(b))
	var root yaml.Node
	if err := dec.Decode(&root); err != nil {
		return nil, invalid("yaml", "$", "invalid YAML")
	}
	var extra yaml.Node
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, invalid("documents", "$", "exactly one YAML document is required")
	}
	if err := inspect(&root, "$", 0); err != nil {
		return nil, err
	}
	if root.Kind != yaml.DocumentNode || len(root.Content) != 1 || root.Content[0].Kind != yaml.MappingNode {
		return nil, invalid("unknown_or_invalid", "$", "configuration must be a mapping")
	}
	return &root, nil
}

func parseCore(root *yaml.Node) (*Config, error) {
	if err := checkYAMLType(root.Content[0], reflect.TypeFor[Config](), "$"); err != nil {
		return nil, err
	}
	canonical, err := yaml.Marshal(root)
	if err != nil {
		return nil, invalid("yaml", "$", "invalid YAML structure")
	}
	c := Config{Limits: Limits{QueueBytes: 16 << 20, QueueItems: 4096, TTLSeconds: 86400, ActiveItems: 4096, MaxAttempts: 8, LockMS: 250}}
	strict := yaml.NewDecoder(bytes.NewReader(canonical))
	strict.KnownFields(true)
	if err := strict.Decode(&c); err != nil {
		return nil, invalid("unknown_or_invalid", "$", "configuration contains an unknown option or invalid value type")
	}
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return &c, nil
}

// yaml.v3 accepts some scalar conversions when decoding into Go values.
// Check the node tags against the same schema the typed decoder uses.
func checkYAMLType(node *yaml.Node, schema reflect.Type, path string) error {
	if schema.Kind() == reflect.Pointer {
		schema = schema.Elem()
	}
	mismatch := func() error { return invalid("unknown_or_invalid", path, "configuration value has the wrong type") }
	switch schema.Kind() {
	case reflect.Struct, reflect.Map:
		if node.Kind != yaml.MappingNode || node.Tag != "!!map" {
			return mismatch()
		}
		for i := 0; i < len(node.Content); i += 2 {
			key, value := node.Content[i].Value, node.Content[i+1]
			if schema == reflect.TypeFor[StageStart]() && value.Value == "" {
				return invalid("stage_selector", path, "empty stage selector")
			}
			childPath := path + ".<entry>"
			var field reflect.Type
			if schema.Kind() == reflect.Map {
				field = schema.Elem()
			} else {
				for j := range schema.NumField() {
					f := schema.Field(j)
					if f.Tag.Get("yaml") == key {
						field, childPath = f.Type, path+"."+key
						break
					}
				}
				if field == nil {
					return invalid("unknown_or_invalid", path, "configuration contains an unknown option")
				}
			}
			if err := checkYAMLType(value, field, childPath); err != nil {
				return err
			}
		}
	case reflect.Slice:
		if node.Kind != yaml.SequenceNode || node.Tag != "!!seq" {
			return mismatch()
		}
		for i, item := range node.Content {
			if err := checkYAMLType(item, schema.Elem(), fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	default:
		if node.Kind != yaml.ScalarNode {
			return mismatch()
		}
		switch schema.Kind() {
		case reflect.String:
			if node.Tag != "!!str" {
				return mismatch()
			}
		case reflect.Bool:
			if node.Tag != "!!bool" {
				return mismatch()
			}
		case reflect.Int:
			if node.Tag != "!!int" {
				return mismatch()
			}
		case reflect.Float64:
			if node.Tag != "!!float" && node.Tag != "!!int" {
				return mismatch()
			}
		default:
			return mismatch()
		}
	}
	return nil
}

func inspect(n *yaml.Node, path string, depth int) error {
	if depth > 16 {
		return invalid("depth_limit", path, "maximum nesting depth is 16")
	}
	if n.Kind == yaml.AliasNode || n.Anchor != "" {
		return invalid("alias", path, "YAML aliases and anchors are not allowed")
	}
	if n.Tag == "!!null" {
		return invalid("null", path, "null values are not allowed")
	}
	if n.Tag != "" && !strings.HasPrefix(n.Tag, "!!") {
		return invalid("tag", path, "custom YAML tags are not allowed")
	}
	if n.Kind == yaml.MappingNode {
		seen := map[string]bool{}
		for i := 0; i < len(n.Content); i += 2 {
			k := n.Content[i]
			if k.Kind != yaml.ScalarNode || k.Tag != "!!str" {
				return invalid("mapping_key", path, "mapping keys must be strings")
			}
			if k.Value == "<<" {
				return invalid("merge", path, "YAML merges are not allowed")
			}
			if seen[k.Value] {
				return invalid("duplicate_key", path, "duplicate mapping key")
			}
			seen[k.Value] = true
		}
	}
	for i, ch := range n.Content {
		childPath := path
		if n.Kind == yaml.MappingNode && i%2 == 0 {
			childPath += ".<key>"
		} else if n.Kind == yaml.SequenceNode {
			childPath += fmt.Sprintf("[%d]", i)
		}
		if err := inspect(ch, childPath, depth+1); err != nil {
			return err
		}
	}
	return nil
}

func (c *Config) Validate() error {
	if c.Version != 1 {
		return invalid("version", "version", "must be integer 1")
	}
	if !identRE.MatchString(c.Project) {
		return invalid("identifier", "project", "invalid project identifier")
	}
	if c.Exporter.Protocol != "otlp-http-protobuf" {
		return invalid("protocol", "exporter.protocol", "unsupported protocol")
	}
	if err := c.checkEnv(c.Exporter.EndpointEnv, "exporter.endpoint_env", false); err != nil {
		return err
	}
	if len(c.Keys) > 16 || len(c.Hosts) > 64 || len(c.Shapes) > 64 || len(c.Sources) > 64 || len(c.Measures) > 64 || len(c.Relationships) > 64 || len(c.Stages) > 64 {
		return invalid("count_limit", "$", "configuration collection exceeds its limit")
	}
	if len(c.Hosts)+len(c.Sources)+len(c.Stages)+len(c.Measures) == 0 {
		return invalid("empty", "$", "at least one host, source, stage or measure is required")
	}
	selectors := map[string]bool{}
	for label, stage := range c.Stages {
		if !identRE.MatchString(label) {
			return invalid("identifier", "stages", "invalid stage label")
		}
		if stage.Start == nil {
			continue
		}
		start := stage.Start
		count := 0
		for kind, value := range map[string]string{"agent": start.Agent, "tool": start.Tool, "skill": start.Skill} {
			if value == "" {
				continue
			}
			count++
			if !externalNameRE.MatchString(value) || value == "*" {
				return invalid("stage_selector", "stages."+label+".start."+kind, "invalid exact selector")
			}
			key := kind + "\x00" + value
			if selectors[key] {
				return invalid("stage_selector", "stages."+label+".start."+kind, "duplicate selector")
			}
			selectors[key] = true
		}
		if count == 0 {
			return invalid("stage_selector", "stages."+label+".start", "at least one selector is required")
		}
	}
	if c.Limits.QueueBytes < 1 || c.Limits.QueueBytes > 32<<20 || c.Limits.QueueItems < 1 || c.Limits.QueueItems > 8192 || c.Limits.TTLSeconds < 1 || c.Limits.TTLSeconds > 31536000 || c.Limits.ActiveItems < 1 || c.Limits.ActiveItems > 4096 || c.Limits.MaxAttempts < 1 || c.Limits.MaxAttempts > 16 || c.Limits.LockMS < 1 || c.Limits.LockMS > 250 {
		return invalid("limits", "limits", "operational limits must be positive and within supported bounds")
	}
	for name, k := range c.Keys {
		p := "keys." + name
		if !identRE.MatchString(name) {
			return invalid("identifier", "keys", "invalid key name")
		}
		if err := c.checkEnv(k.Env, p+".env", true); err != nil {
			return err
		}
		if k.Share != "" && k.Share != "local" && k.Share != "export" {
			return invalid("share", p+".share", "must be local or export")
		}
	}
	if c.RevisionEnv != "" {
		if err := c.checkEnv(c.RevisionEnv, "revision_env", true); err != nil {
			return err
		}
	}
	for name, h := range c.Hosts {
		if name != "claude-code" && name != "codex" {
			return invalid("host", "hosts", "unsupported host")
		}
		if h.Continuations != "" && (name != "claude-code" || h.Continuations != "ordered" && h.Continuations != "strict") {
			return invalid("host", "hosts."+name+".continuations", "expected strict or ordered on claude-code")
		}
		if len(h.Receipts) > 64 {
			return invalid("count_limit", "hosts."+name+".receipts", "too many receipts")
		}
		for agent, source := range h.Receipts {
			if !externalNameRE.MatchString(agent) || agent == "*" {
				return invalid("identifier", "hosts."+name+".receipts", "invalid exact agent type")
			}
			declared, ok := c.Sources[source]
			if !ok || declared.Class != "receipt" {
				return invalid("reference", "hosts."+name+".receipts", "receipt must reference a declared receipt source")
			}
		}
		if h.Usage != nil {
			if name != "codex" {
				return invalid("usage", "hosts."+name+".usage", "native usage mapping is supported only for codex")
			}
			declared, ok := c.Sources[h.Usage.Source]
			if !ok || declared.Class != "event" {
				return invalid("reference", "hosts."+name+".usage.source", "unknown source")
			}
			if len(h.Usage.Fields) == 0 || len(h.Usage.Fields) > 64 {
				return invalid("count_limit", "hosts."+name+".usage.fields", "usage mapping requires 1-64 fields")
			}
			shape := c.Shapes[declared.Shape]
			for field, path := range h.Usage.Fields {
				target, exists := shape.Fields[field]
				if !exists || (target.Type != "integer" && target.Type != "number") {
					return invalid("usage_field", "hosts."+name+".usage.fields", "usage targets must be declared numeric fields")
				}
				if !validUsagePath(path) {
					return invalid("usage_path", "hosts."+name+".usage.fields", "invalid usage field path")
				}
			}
		}
	}
	for n, s := range c.Shapes {
		if !identRE.MatchString(n) {
			return invalid("identifier", "shapes", "invalid shape name")
		}
		if len(s.Fields) > 64 {
			return invalid("count_limit", "shapes."+n+".fields", "too many fields")
		}
		for fn, f := range s.Fields {
			p := "shapes." + n + ".fields." + fn
			if !identRE.MatchString(fn) {
				return invalid("identifier", "shapes.fields", "invalid field name")
			}
			if f.Type != "string" && f.Type != "boolean" && f.Type != "integer" && f.Type != "number" {
				return invalid("field_type", p+".type", "unsupported field type")
			}
			if f.Share != "" && f.Share != "local" && f.Share != "export" {
				return invalid("share", p+".share", "must be local or export")
			}
			if f.Values != nil && (len(f.Values) == 0 || len(f.Values) > 32) {
				return invalid("count_limit", p+".values", "enum requires 1-32 values")
			}
			seen := map[string]bool{}
			for _, v := range f.Values {
				if f.Type != "string" || v == "" || len(v) > 1024 || !utf8.ValidString(v) || seen[v] {
					return invalid("values", p+".values", "values must be distinct nonempty strings")
				}
				seen[v] = true
			}
		}
	}
	for n, s := range c.Sources {
		if !identRE.MatchString(n) {
			return invalid("identifier", "sources", "invalid source name")
		}
		if _, ok := c.Shapes[s.Shape]; !ok {
			return invalid("reference", "sources."+n+".shape", "unknown shape")
		}
		if s.Class != "receipt" && s.Class != "evidence" && s.Class != "event" {
			return invalid("source_class", "sources."+n+".class", "unsupported class")
		}
	}
	rels := map[string]bool{}
	for i, r := range c.Relationships {
		if !identRE.MatchString(r) || rels[r] {
			return invalid("relationship", fmt.Sprintf("relationships[%d]", i), "invalid or duplicate relationship")
		}
		rels[r] = true
	}
	inst := map[string]bool{}
	for n, m := range c.Measures {
		if !instrumentRE.MatchString(n) || inst[strings.ToLower(n)] {
			return invalid("instrument", "measures", "invalid or conflicting instrument name")
		}
		inst[strings.ToLower(n)] = true
		if c.Projection.Usage && strings.EqualFold(n, UsageMetric) {
			return invalid("instrument", "measures", UsageMetric+" is reserved by projection.usage")
		}
		if m.Kind != "counter" && m.Kind != "histogram" {
			return invalid("measure_kind", "measures."+n+".kind", "unsupported measure kind")
		}
		if m.Unit == "" || len(m.Unit) > 63 || strings.IndexFunc(m.Unit, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
			return invalid("unit", "measures."+n+".unit", "unit must be a bounded printable ASCII string")
		}
		if m.Source == "@tool_failure" {
			if m.Kind != "counter" || m.Field != "" || m.Unit != "1" {
				return invalid("measure_field", "measures."+n, "@tool_failure supports only a counter with unit 1")
			}
			if !c.Projection.Failures {
				return invalid("measure_field", "measures."+n+".source", "@tool_failure requires projection.failures")
			}
		} else if m.Source != "@attempt" {
			s, ok := c.Sources[m.Source]
			if !ok {
				return invalid("reference", "measures."+n+".source", "unknown source")
			}
			if m.Field != "" {
				shape := c.Shapes[s.Shape]
				f, ok := shape.Fields[m.Field]
				if !ok {
					return invalid("reference", "measures."+n+".field", "unknown field")
				}
				if f.Type != "integer" && f.Type != "number" {
					return invalid("measure_field", "measures."+n+".field", "measurement field must be numeric")
				}
				if f.Share != "export" {
					return invalid("measure_field", "measures."+n+".field", "measurement field must allow export")
				}
			}
		} else if !(m.Kind == "counter" && m.Field == "" && m.Unit == "1") && (m.Field != "duration_ms" || m.Unit != "ms") {
			return invalid("measure_field", "measures."+n, "@attempt supports duration_ms in ms")
		}
		if m.Kind == "histogram" {
			if m.Field == "" || len(m.Bounds) == 0 || len(m.Bounds) > 32 {
				return invalid("bounds", "measures."+n, "histogram requires field and 1-32 bounds")
			}
			for i, v := range m.Bounds {
				if math.IsNaN(v) || math.IsInf(v, 0) || i > 0 && v <= m.Bounds[i-1] {
					return invalid("bounds", "measures."+n+".bounds", "bounds must be finite and increasing")
				}
			}
		} else if m.Bounds != nil {
			return invalid("bounds", "measures."+n+".bounds", "counter does not accept bounds")
		}
		cardinality := 1
		dimensions := map[string]bool{}
		for _, by := range m.By {
			if m.Source == "@tool_failure" {
				if by != "error.type" || dimensions[by] {
					return invalid("measure_dimension", "measures."+n+".by", "@tool_failure supports only error.type")
				}
				dimensions[by] = true
				continue
			}
			if !identRE.MatchString(by) {
				return invalid("identifier", "measures."+n+".by", "invalid field name")
			}
			if m.Source == "@attempt" {
				return invalid("measure_dimension", "measures."+n+".by", "@attempt does not support dimensions")
			}
			source := c.Sources[m.Source]
			f, ok := c.Shapes[source.Shape].Fields[by]
			if !ok || f.Share != "export" || f.Optional || dimensions[by] || (f.Type != "string" && f.Type != "boolean") || (f.Type == "string" && len(f.Values) == 0) {
				return invalid("measure_dimension", "measures."+n+".by", "dimensions must be distinct required shared finite strings or booleans")
			}
			dimensions[by] = true
			if f.Type == "boolean" {
				cardinality *= 2
			} else {
				cardinality *= len(f.Values)
			}
			if cardinality > 128 {
				return invalid("measure_dimension", "measures."+n+".by", "too many label combinations")
			}
		}
	}
	return nil
}

func (c *Config) checkEnv(v, path string, business bool) error {
	if !envRE.MatchString(v) {
		return invalid("environment_name", path, "invalid environment variable name")
	}
	upper := strings.ToUpper(v)
	blocked := map[string]bool{"NODRAIL_OTLP_TOKEN": true, "NODRAIL_CONFIG": true, "NODRAIL_ROOT": true, "NODRAIL_STATE_DIR": true}
	if blocked[upper] || (business && (upper == "NODRAIL_OTLP_ENDPOINT" || strings.EqualFold(v, c.Exporter.EndpointEnv))) {
		return invalid("environment_name", path, "runtime control variables cannot be used as business values")
	}
	return nil
}

// MatchStage selects the unique declared stage for one exact selector value.
func (c *Config) MatchStage(kind, value string) string {
	if value == "" {
		return ""
	}
	for label, stage := range c.Stages {
		if stage.Start == nil {
			continue
		}
		selector := ""
		switch kind {
		case "agent":
			selector = stage.Start.Agent
		case "tool":
			selector = stage.Start.Tool
		case "skill":
			selector = stage.Start.Skill
		}
		if selector == value {
			return label
		}
	}
	return ""
}

// ProjectData validates a shape's data and returns only explicitly shared fields.
func (c *Config) ProjectData(source string, data map[string]any) (map[string]any, error) {
	s, ok := c.Sources[source]
	if !ok {
		return nil, invalid("source", "source", "unknown source")
	}
	shape := c.Shapes[s.Shape]
	for k := range data {
		if _, ok := shape.Fields[k]; !ok {
			return nil, invalid("unknown_field", "data", "field is not declared")
		}
	}
	projected := map[string]any{}
	names := make([]string, 0, len(shape.Fields))
	for k := range shape.Fields {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		f := shape.Fields[k]
		v, ok := data[k]
		// Strict structured outputs use null for an absent optional field.
		if v == nil && f.Optional {
			continue
		}
		if !ok {
			return nil, invalid("required", "data."+k, "required field is missing")
		}
		normalized, err := normalizeValue(f, v, "data."+k)
		if err != nil {
			return nil, err
		}
		if f.Share == "export" {
			projected[k] = normalized
		}
	}
	return projected, nil
}

func normalizeValue(f Field, v any, path string) (any, error) {
	var out any
	switch f.Type {
	case "string":
		x, ok := v.(string)
		if !ok {
			return nil, invalid("type", path, "expected string")
		}
		if len([]byte(x)) > 1024 {
			return nil, invalid("size_limit", path, "string exceeds 1024 bytes")
		}
		out = x
		for _, allowed := range f.Values {
			if allowed == x {
				goto valid
			}
		}
		if len(f.Values) > 0 {
			return nil, invalid("enum", path, "value is outside declared values")
		}
	case "boolean":
		x, ok := v.(bool)
		if !ok {
			return nil, invalid("type", path, "expected boolean")
		}
		out = x
	case "integer":
		var x int64
		switch n := v.(type) {
		case int:
			x = int64(n)
		case int64:
			x = n
		case int32:
			x = int64(n)
		case json.Number:
			i, e := strconv.ParseInt(string(n), 10, 64)
			if e != nil || i < -(1<<53-1) || i > (1<<53-1) {
				return nil, invalid("type", path, "expected integer")
			}
			x = i
		default:
			return nil, invalid("type", path, "expected integer")
		}
		if x < -(1<<53-1) || x > (1<<53-1) {
			return nil, invalid("range", path, "integer exceeds the safe exact range")
		}
		out = x
	case "number":
		var x float64
		switch n := v.(type) {
		case float64:
			x = n
		case float32:
			x = float64(n)
		case int:
			x = float64(n)
		case int64:
			x = float64(n)
		case json.Number:
			f, e := strconv.ParseFloat(string(n), 64)
			if e != nil {
				return nil, invalid("type", path, "expected number")
			}
			x = f
		default:
			return nil, invalid("type", path, "expected number")
		}
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil, invalid("number", path, "number must be finite")
		}
		out = x
	default:
		return nil, invalid("field_type", path, "unsupported field type")
	}
valid:
	return out, nil
}

// Endpoint validates an OTLP HTTP base URL. Callers append signal paths separately.
func Endpoint(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u == nil {
		return nil, invalid("endpoint", "exporter.endpoint", "invalid endpoint URL")
	}
	if u.User != nil || u.RawQuery != "" || u.ForceQuery || strings.Contains(raw, "#") || u.Hostname() == "" {
		return nil, invalid("endpoint", "exporter.endpoint", "userinfo, query, fragment and empty host are not allowed")
	}
	if u.Scheme != "https" && !((u.Scheme == "http") && loopback(u.Hostname())) {
		return nil, invalid("endpoint", "exporter.endpoint", "endpoint must use HTTPS or literal loopback HTTP")
	}
	if strings.Contains(u.Path, "..") {
		return nil, invalid("endpoint", "exporter.endpoint", "path traversal is not allowed")
	}
	return u, nil
}
func loopback(host string) bool {
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.Zone() == "" && ip.IsLoopback()
}
