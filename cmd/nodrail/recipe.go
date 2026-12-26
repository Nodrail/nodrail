package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/input"
)

const starter = "version: 1\nproject: workspace\nmodules: [execution]\n"

func recipeCommand(args []string, out, stderr io.Writer) int {
	command, rest := args[0], args[1:]
	engineOnly := false
	snapshot := false
	if command == "config" {
		if len(rest) == 0 || rest[0] != "expand" {
			return exitErr(stderr, input.Error("invalid_arguments"))
		}
		rest = rest[1:]
		if i := slices.Index(rest, "--engine"); i >= 0 {
			engineOnly = true
			rest = slices.Delete(rest, i, i+1)
		} else if i := slices.Index(rest, "--sdk"); i >= 0 {
			snapshot = true
			rest = slices.Delete(rest, i, i+1)
		}
	}
	opts, err := options(command, rest)
	if err != nil {
		return exitErr(stderr, err)
	}
	path := opts.flags["config"]
	if path == "" && command != "init" {
		path = os.Getenv("NODRAIL_CONFIG")
	}
	if path == "" {
		path = "nodrail.yaml"
	}
	if command == "init" {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if os.IsExist(err) {
			return exitErr(stderr, input.Error("config_exists"))
		}
		if err != nil {
			return exitErr(stderr, input.Error("write_error"))
		}
		_, err = f.WriteString(starter)
		if closeErr := f.Close(); err != nil || closeErr != nil {
			return exitErr(stderr, input.Error("write_error"))
		}
		fmt.Fprintln(out, "Created", path)
		return 0
	}
	recipe, err := config.Expand(path)
	if err != nil {
		return exitErr(stderr, err)
	}
	var value any = recipe.Document
	if snapshot {
		value = map[string]any{"recipe": recipe.Document, "engine": recipeID(recipe, false), "full": recipeID(recipe, true)}
	}
	if engineOnly {
		value = recipe.Document["observe"]
	}
	if command == "explain" {
		value = explain(recipe)
	}
	enc := json.NewEncoder(out)
	if command == "explain" {
		enc.SetIndent("", "  ")
	}
	if err := enc.Encode(value); err != nil {
		return exitErr(stderr, input.Error("output_error"))
	}
	return 0
}

// Compare the parsed engine and SDK rules. Equivalent formatting and
// adapter-only extensions must not rotate the durable delivery queue.
func recipeID(r *config.Recipe, full bool) string {
	var rules any
	if full {
		rules = r.Document["python"]
	}
	raw, _ := json.Marshal([]any{r.Engine, rules})
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

func loadForRecorder(path string) (*config.Config, error) {
	want := os.Getenv("NODRAIL_SDK_EXPECTED")
	if want == "" {
		return config.Load(path)
	}
	r, err := config.Expand(path)
	if err != nil {
		return nil, err
	}
	mode, id, _ := strings.Cut(want, ".")
	if (mode != "full" && mode != "engine") || recipeID(r, mode == "full") != id {
		return nil, input.Error("recipe_changed")
	}
	return r.Engine, nil
}

// Show the export surface without printing callback constants, environment
// values, extension data or potentially large actor lists.
func explain(recipe *config.Recipe) map[string]any {
	cfg := recipe.Engine
	result := map[string]any{"project": cfg.Project, "endpoint_env": cfg.Exporter.EndpointEnv, "project_names": cfg.Projection.Names,
		"project_failures": cfg.Projection.Failures, "project_native_ids": cfg.Projection.NativeIDs,
		"project_usage": cfg.Projection.Usage}
	if len(recipe.Modules) > 0 {
		result["modules"] = recipe.Modules
	}
	if len(cfg.Hosts) > 0 {
		result["hosts"] = slices.Sorted(maps.Keys(cfg.Hosts))
	}
	if len(cfg.Stages) > 0 {
		result["stages"] = slices.Sorted(maps.Keys(cfg.Stages))
	}
	if len(cfg.Measures) > 0 {
		result["measures"] = slices.Sorted(maps.Keys(cfg.Measures))
	}
	fields := map[string][]string{}
	add := func(name, share string) {
		if share == "" {
			share = "local"
		}
		fields[share] = append(fields[share], name)
	}
	for k, v := range cfg.Keys {
		add("keys."+k, v.Share)
	}
	for k, src := range cfg.Sources {
		for f, spec := range cfg.Shapes[src.Shape].Fields {
			add(k+"."+f, spec.Share)
		}
	}
	for _, names := range fields {
		slices.Sort(names)
	}
	if len(fields) > 0 {
		result["fields"] = fields
	}
	if py, ok := recipe.Document["python"].(map[string]any); ok {
		for _, k := range []string{"functions", "intervals", "runs"} {
			if entries, ok := py[k].(map[string]any); ok {
				result["python."+k] = slices.Sorted(maps.Keys(entries))
			}
		}
	}
	return result
}

// Observe the outer process only. Neither its program arguments nor output
// enter a record. Child exit codes remain the command's exit codes.
func runCommand(args []string, stdin io.Reader, out, stderr io.Writer) int {
	i := slices.Index(args, "--")
	if i < 0 || i+1 == len(args) {
		return exitErr(stderr, input.Error("invalid_arguments"))
	}
	opts, err := options("exec", args[:i])
	if err != nil {
		return exitErr(stderr, err)
	}
	path := opts.value("config", "NODRAIL_CONFIG")
	if path == "" {
		path = "nodrail.yaml"
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return exitErr(stderr, input.Error("invalid_config_path"))
	}
	cfg, store, err := load(path, true, false)
	if err != nil {
		return exitErr(stderr, err)
	}
	run, attempt := randomID(), randomID()
	record := func(op string) string {
		now := time.Now().UTC()
		row := map[string]string{"op": op, "id": randomID(), "at": now.Format(time.RFC3339Nano), "run": run, "attempt": attempt}
		if op == "start" {
			row["actor"] = "command"
		}
		b, _ := json.Marshal(row)
		o, err := input.Script(b, cfg, now)
		if err != nil {
			exitErr(stderr, err)
			return ""
		}
		ack, token, err := store.AdmitAndReserve(o)
		if err != nil {
			exitErr(stderr, err)
			return ""
		}
		if token != "" {
			startSender(store, path, token)
		}
		if ack.Status != "accepted" {
			exitErr(stderr, input.Error(ack.Code))
			return ""
		}
		return ack.Traceparent
	}
	cmd := exec.Command(args[i+1], args[i+2:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdin, out, stderr
	if trace := record("start"); trace != "" {
		defer record("end")
		cmd.Env = append(os.Environ(), "NODRAIL_TRACEPARENT="+trace, "NODRAIL_CONFIG="+path)
	}
	if err = cmd.Run(); err == nil {
		return 0
	}
	if e, ok := err.(*exec.ExitError); ok {
		if status, ok := e.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return 128 + int(status.Signal())
		}
		return e.ExitCode()
	}
	fmt.Fprintln(stderr, "nodrail: cannot start command")
	if os.IsPermission(err) {
		return 126
	}
	return 127
}
