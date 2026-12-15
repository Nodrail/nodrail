package config

import (
	"errors"
	"strings"
	"testing"
)

func TestStrictPythonRecipes(t *testing.T) {
	prefix := sampleRoot + `modules: [execution]
observations:
  batch: {kind: event, fields: {units: integer}}
  rating: {kind: receipt, fields: {result: [ok, bad]}}
  note: {kind: event, fields: {value: string}}
python:
  `
	rule := func(s string) string { return "functions: {check: {rules: [{" + s + "}]}}" }
	for _, s := range []string{
		rule("event: batch, fields: {units: output.units}"),
		rule("on: raise, event: note, fields: {value: error.type}"),
		rule("event: batch, fields: {units: [output, 'dotted.key', 0]}"),
		rule("when: {args.full: true}, receipt: {format: jsonl, source: rating, fields: {result: grade}, from: output}"),
		"functions: {work: {actor: packer}}",
		"runs: {shift: {}}\n  functions: {scan: {target: run, rules: [{start: {id: args.id, actor: args.name}}, {end: args.id}]}}",
		"commands: [{executable: tool, actor: worker, exit: batch, exit_field: units}]",
	} {
		if _, err := Parse([]byte(prefix + s)); err != nil {
			t.Errorf("%s: %v", s, err)
		}
	}
	for _, s := range []string{
		rule("evnt: batch, fields: {units: output.units}"),
		rule("event: batch, on: retrun, fields: {units: output.units}"),
		rule("event: batch, fields: {unit: output.n}"),
		rule("event: batch, fields: {units: outpt.n}"),
		rule("event: batch, when: {arg.item: true}, fields: {units: output.n}"),
		rule("event: batch, fields: {units: []}"),
		rule("event: batch, fields: {units: [output, {}]}"),
		rule("event: batch, constants: {units: text}"),
		rule("event: batch"),
		rule("event: batch, capture: batch, fields: {units: output.n}"),
		rule("fields: {units: output.n}"),
		rule("end: args.id"),
		rule("receipt: {format: jsno, source: rating, fields: {result: grade}, from: output}"),
		rule("receipt: {format: json, source: rating, fields: {reslt: grade}, from: output}"),
		rule("receipt: {format: json, source: rating, fields: {result: grade}, from: output, onwer: actor}"),
		rule("receipt: {format: key_value_block, source: rating, fields: {result: grade}, from: output, header: no_owner, separator: '='}"),
		"functions: {check: {target: runt, rules: []}}",
		"functions: {check: {rule: []}}",
		"functions: {check: {target: run, rules: [{start: {id: args.id, actor: args.name, deny: {whn: {output: true}}}}]}}",
		"commands: [{executable: x, actor: test, exiit: batch}]",
		"commands: [{executable: x, actor: test, exit: batch, exit_field: missing}]",
		"commands: [{executable: x, actor: test, actor_argument: --role}]",
		"bindings: {batch: {lables: {}}}",
		"bindings: {batch: {extract: {units: {pth: [used]}}}}",
		"bindings: {batch: {extract: {units: {path: [used], present: missing}}}}",
		"runs: {shift: {scpoe: [x]}}",
		"intervals: {waiting: {}}",
	} {
		_, err := Parse([]byte(prefix + s))
		var v *ValidationError
		if !errors.As(err, &v) {
			t.Errorf("accepted %s", s)
			continue
		}
		if strings.Contains(s, "evnt:") && !strings.Contains(v.Path, "python.functions.check.rules[0].evnt") {
			t.Error(v.Path)
		}
	}
}
