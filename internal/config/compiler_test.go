package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const sampleRoot = "version: 1\nproject: laboratory\n"

func TestSDKDelivery(t *testing.T) {
	dir := t.TempDir()
	prefix := sampleRoot + "modules: [execution]\nobservations:\n  batch: {kind: identity, env: BATCH, share: export}\npython:\n  delivery: "
	for _, spec := range []string{"{mode: durable, attempts: 0}", "{mode: broken}", "{mode: durable, liveness_key: wrong}", "{mode: direct, liveness_key: batch}", "{mode: direct, timout: 50}", "{mode: durable, retry_ms: -1}"} {
		p := writeRecipe(t, dir, "nodrail.yaml", prefix+spec+"\n")
		if _, err := Load(p); err == nil {
			t.Fatalf("accepted %s", spec)
		}
	}
	p := writeRecipe(t, dir, "nodrail.yaml", prefix+"{mode: durable, timeout_ms: 200, attempts: 2, retry_ms: 5, liveness_key: batch}\n")
	if _, err := Load(p); err != nil {
		t.Fatal(err)
	}
}

func TestContinuationOptions(t *testing.T) {
	dir := t.TempDir()
	writeRecipe(t, dir, "binding.yaml", `observations:
  result:
    kind: receipt
    fields: {grade: integer}
    bind: {host: claude-code, actors: {"": [maker]}}
`)
	p := writeRecipe(t, dir, "nodrail.yaml", sampleRoot+"modules: [./binding.yaml]\nhosts: {claude-code: {continuations: ordered}}\n")
	cfg, err := Load(p)
	if err != nil || cfg.Hosts["claude-code"].Continuations != "ordered" || cfg.Hosts["claude-code"].Receipts["maker"] != "result" {
		t.Fatalf("composition failed: %v", err)
	}
	for _, spec := range []string{"claude-code: {continuations: guess}", "codex: {continuations: ordered}", "claude-code: {receipts: {maker: result}}"} {
		writeRecipe(t, dir, "nodrail.yaml", sampleRoot+"modules: [./binding.yaml]\nhosts: {"+spec+"}\n")
		if _, err := Load(p); err == nil {
			t.Fatalf("accepted %s", spec)
		}
	}
}

func writeRecipe(t *testing.T, dir, file, body string) string {
	t.Helper()
	path := filepath.Join(dir, file)
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestRecipeComposition(t *testing.T) {
	dir := t.TempDir()
	root := writeRecipe(t, dir, "nodrail.yaml", sampleRoot+`modules:
  - execution
  - claude-code
  - codex
  - {use: ./quality.yaml, with: {field: grade, choices: [high, low]}}
  - {use: usage, with: {source: power, field: watt, name: lab.power}}
export: {otlp: LAB_DESTINATION}
observations:
  batch: {kind: identity, env: LAB_BATCH}
  mix: {kind: stage, start: {tool: Mixer}}
  proof: {kind: evidence, fields: {sample: string}}
  lab.weight: {kind: counter, from: weigh.output.grams, share: export, when: {args.mode: dry}}
  lab.elapsed: {kind: histogram, from: "@attempt.duration_ms", unit: ms, bounds: [2, 4]}
  check:
    kind: receipt
    fields: {score: integer}
    bind: {host: claude-code, actors: {"test:": [inspector]}, aliases_to: reader.roles}
measures:
  lab.count: {kind: counter, source: "@attempt", unit: "1"}
`)
	writeRecipe(t, dir, "quality.yaml", `parameters: {field: category, choices: [a]}
modules:
 - use: receipts
   with: {name: lab.samples, source: sample, field: "{{field}}", values: ["{{...choices}}", none]}
`)
	a, err := Expand(root)
	if err != nil {
		t.Fatal(err)
	}
	b, err := Expand(root)
	if err != nil || !reflect.DeepEqual(a, b) {
		t.Fatal("unstable expansion", err)
	}
	cfg, err := Load(root)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Exporter.EndpointEnv != "LAB_DESTINATION" || cfg.Hosts["claude-code"].Receipts["test:inspector"] != "check" || len(cfg.Measures) != 6 || cfg.Stages["mix"].Start.Tool != "Mixer" || cfg.Sources["proof"].Class != "evidence" || cfg.Shapes["proof"].Fields["sample"].Share != "" {
		t.Fatal("lost declarations")
	}
	if !reflect.DeepEqual(cfg.Shapes["sample"].Fields["grade"].Values, []string{"high", "low", "none"}) {
		t.Fatal("typed inputs")
	}
	if a.Document["reader"].(object)["roles"].(object)["test:inspector"] != "inspector" {
		t.Fatal("alias")
	}
	for _, doc := range []any{a.Document, a.Document["observe"]} {
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		back, err := Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		back.composed = true
		if !reflect.DeepEqual(cfg, back) {
			t.Fatal("expanded recipe changed semantics")
		}
	}
}

func TestModuleReloadAndConfinement(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "work")
	if err := os.MkdirAll(filepath.Join(dir, "more"), 0700); err != nil {
		t.Fatal(err)
	}
	root := writeRecipe(t, dir, "nodrail.yaml", sampleRoot+"modules: [./more/main.yaml]\n")
	writeRecipe(t, dir, "more/main.yaml", "modules: [../leaf.yaml]\n")
	writeRecipe(t, dir, "leaf.yaml", "modules: [codex]\n")
	cfg, err := Load(root)
	if err != nil {
		t.Fatal(err)
	}
	writeRecipe(t, dir, "leaf.yaml", "modules: [claude-code]\n")
	next, err := cfg.Reload(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := next.Hosts["claude-code"]; !ok {
		t.Fatal("cached stale transitive dependency")
	}
	external := writeRecipe(t, base, "outside.yaml", "modules: [execution]\n")
	if err := os.Symlink(external, filepath.Join(dir, "outside.yaml")); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"modules: [./more/main.yaml]", "modules: [../outside.yaml]", "modules: [./outside.yaml]", "projection: {names: true}", "limits: {queue_items: 10}", "export: {otlp: OTHER_ENDPOINT}"} {
		writeRecipe(t, dir, "leaf.yaml", bad)
		if _, err := cfg.Reload(root); err == nil {
			t.Fatalf("allowed %s", bad)
		}
	}
}

func TestCompilerRejectsInvalidRecipes(t *testing.T) {
	for _, s := range []string{
		"modules: [execution, execution]",
		"modules: [https://example.test/mod.yaml]",
		"modules: [receipts]",
		"modules: [{use: execution, with: {typo: false}}]",
		"modules: [{use: execution, with: {bounds: [20, 10]}}]",
		"modules: [execution]\nproject: duplicate",
		"modules: [execution]\nobservations: {test: {kind: unknown}}",
		"modules: [execution]\nobservations: {x: {kind: counter, from: unknown}}",
		"observations: {x: {kind: event, fields: {value: integer}}, y: {kind: counter, from: x.value}}",
		"observations: {price: {kind: counter, from: call.output.cost}}",
		"observations: {x: {kind: event, fields: {value: string}, share: all}}",
		"observations: {r: {kind: receipt, fields: {x: string}, bind: {host: codex, actors: {'': [a,a]}}}}",
		"observations: {x: {kind: event, fields: {value: string}}}\nshapes: {x: {fields: {}}}",
		"modules: [execution]\nobservations: {x: {kind: interval, key: missing}}",
		"modules: [execution]\npython: {bindings: {x: {source: missing}}}",
		"parameters: {x: string}\nmodules: [execution, '{{...x}}']",
		"modules: [execution]\nextensions: {observe: {}}",
		"modules: [execution]\npython: {functions: {a: {rules: [{event: absent}]}}}",
		"modules: [execution]\npython: {runs: {a: {interval: missing}}}",
		"modules: [execution]\nobservations: {x: {kind: counter, from: call.output.amount, share: export, when: 123}}",
		"modules: [execution]\nobservations: {x: {kind: receipt, fields: {grade: [a, b]}, share: export}}\npython: {functions: {a: {rules: [{event: x}]}}}",
		"modules: [execution]\npython: {lineage: {keys: [unknown], labels: [x]}}",
		"modules: [execution]\nextensions: {example: {date: 2026-01-01}}",
		"modules: [" + strings.Repeat("execution,", 65) + "]",
	} {
		if _, err := Parse([]byte(sampleRoot + s + "\n")); err == nil {
			t.Errorf("accepted %s", s)
		}
	}
}
