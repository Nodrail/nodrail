package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/engine"
	"nodrail.local/observe/internal/hosts"
	"nodrail.local/observe/internal/input"
	"nodrail.local/observe/internal/model"
)

const version = "0.1.1"
const maxNative = 1 << 20

func main() { os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr)) }

func run(args []string, stdin io.Reader, out, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: nodrail init|validate|explain|config expand|exec|schema|hook|record|stage|receipt|flush|status|version")
		return 2
	}
	command := args[0]
	if command == "init" || command == "explain" || command == "config" {
		return recipeCommand(args, out, stderr)
	}
	if command == "exec" {
		return runCommand(args[1:], stdin, out, stderr)
	}
	if command == "hook" {
		// A burst already runs many processes. Avoid a full scheduler per hook.
		runtime.GOMAXPROCS(1)
		if len(args) == 2 {
			hook(args[1], stdin)
		}
		fmt.Fprintln(out, "{}")
		return 0
	}
	if command == "version" && len(args) == 1 {
		fmt.Fprintf(out, "nodrail %s observe/1\n", version)
		return 0
	}
	if command == "_drain" {
		if len(args) != 2 {
			return 2
		}
		_, store, err := load(os.Getenv("NODRAIL_CONFIG"), true, false)
		if err != nil {
			return exitErr(stderr, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		token := args[1]
		if token == "inbox" {
			// Coalesce the burst. Release before Flush's second pass to
			// close the race with a publisher joining the departing worker.
			lock := os.NewFile(3, "inbox.drain")
			time.Sleep(8 * time.Millisecond)
			err = store.RecoverPublished(ctx)
			lock.Close()
			if err != nil {
				return exitErr(stderr, err)
			}
			token = ""
		}
		summary, err := store.Flush(ctx, token)
		// A full time slice with due work needs a successor even when the
		// producer has stopped. Never respawn on a state or generation error.
		if errors.Is(err, engine.ErrIncomplete) && summary.Pending > summary.Deferred {
			wake(store, os.Getenv("NODRAIL_CONFIG"))
		}
		return 0
	}
	switch command {
	case "validate", "schema", "record", "stage", "receipt", "status", "flush":
	default:
		return exitErr(stderr, input.Error("unknown_command"))
	}
	opts, err := options(command, args[1:])
	if err != nil {
		return exitErr(stderr, err)
	}
	path := opts.value("config", "NODRAIL_CONFIG")
	if path == "" && command == "validate" {
		path = "nodrail.yaml"
	}
	if path == "" {
		return exitErr(stderr, input.Error("missing_config"))
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return exitErr(stderr, input.Error("invalid_config_path"))
	}
	cfg, store, err := load(path, command != "validate" && command != "schema", command == "status" && !opts.export)
	if err != nil {
		if command == "validate" && code(err) == "version" {
			fmt.Fprintln(stderr, "For a legacy policy configuration, start with an Observe v1 recipe and declare the sources and fields to export.")
		}
		return exitErr(stderr, err)
	}
	enc := json.NewEncoder(out)
	switch command {
	case "validate":
		_ = enc.Encode(map[string]any{"valid": true, "version": cfg.Version, "project": cfg.Project})
	case "schema":
		source, ok := cfg.Sources[opts.name]
		if !ok {
			return exitErr(stderr, input.Error("unknown_source"))
		}
		shape := cfg.Shapes[source.Shape]
		properties := make(map[string]any, len(shape.Fields))
		required := make([]string, 0, len(shape.Fields))
		for name, field := range shape.Fields {
			typ := any(field.Type)
			if field.Optional {
				typ = []string{field.Type, "null"}
			}
			property := map[string]any{"type": typ}
			if field.Values != nil {
				values := make([]any, 0, len(field.Values))
				for _, value := range field.Values {
					values = append(values, value)
				}
				if field.Optional {
					values = append(values, nil)
				}
				property["enum"] = values
			}
			properties[name] = property
			required = append(required, name)
		}
		sort.Strings(required)
		if err := enc.Encode(map[string]any{
			"type": "object", "properties": properties,
			"additionalProperties": false, "required": required,
		}); err != nil {
			return exitErr(stderr, input.Error("output_error"))
		}
	case "record":
		return record(stdin, enc, cfg, store, path)
	case "stage", "receipt":
		return instrument(opts, stdin, enc, stderr, cfg, store, path)
	case "status":
		var result engine.Summary
		if opts.export {
			result, err = store.ExportHealth()
		} else {
			result, err = store.Status()
		}
		if err != nil {
			return exitErr(stderr, err)
		}
		if opts.export {
			wake(store, path)
		}
		_ = enc.Encode(result)
	case "flush":
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		result, err := store.Flush(ctx, "")
		if result.Counters != nil {
			_ = enc.Encode(result)
		}
		if err != nil {
			return exitErr(stderr, err)
		}
	}
	return 0
}

func load(path string, forState, allowMissingEndpoint bool) (*config.Config, *engine.Store, error) {
	cfg, err := loadForRecorder(path)
	if err != nil || !forState {
		return cfg, nil, err
	}
	rawEndpoint := os.Getenv(cfg.Exporter.EndpointEnv)
	var endpoint *url.URL
	if rawEndpoint != "" || !allowMissingEndpoint {
		endpoint, err = config.Endpoint(rawEndpoint)
		if err != nil {
			return nil, nil, err
		}
	}
	store, err := engine.Open(cfg, path, os.Getenv("NODRAIL_STATE_DIR"), version, endpoint)
	return cfg, store, err
}

func hook(adapter string, stdin io.Reader) {
	path, root := os.Getenv("NODRAIL_CONFIG"), os.Getenv("NODRAIL_ROOT")
	if !filepath.IsAbs(path) || !filepath.IsAbs(root) {
		return
	}
	cfg, err := config.Load(path)
	if err != nil {
		return
	}
	if _, enabled := cfg.Hosts[adapter]; !enabled {
		return
	}
	raw, err := io.ReadAll(io.LimitReader(stdin, maxNative+1))
	if err != nil || len(raw) > maxNative {
		return
	}
	observation, ok := hosts.Decode(adapter, root, raw, cfg, time.Now().UTC())
	if !ok {
		return
	}
	if observation.Op == "session.start" {
		// Never queue a malformed value. The session then starts its own trace.
		parent := os.Getenv("NODRAIL_TRACEPARENT")
		if _, _, _, valid := input.TraceContext(parent); valid {
			observation.Traceparent = parent
		}
	}
	endpoint, err := config.Endpoint(os.Getenv(cfg.Exporter.EndpointEnv))
	if err != nil {
		return
	}
	store, err := engine.Open(cfg, path, os.Getenv("NODRAIL_STATE_DIR"), version, endpoint)
	if err != nil {
		return
	}
	if observation.Diagnostic == "usage_unavailable" {
		store.UsageUnavailable()
		return
	}
	leader, err := store.AdmitHook(observation)
	if err == nil && leader != nil {
		defer leader.Close()
		startSender(store, path, "inbox", leader)
	}
}

func wake(store *engine.Store, path string) {
	token, err := store.Reserve()
	if err != nil || token == "" {
		return
	}
	startSender(store, path, token)
}

func startSender(store *engine.Store, path, token string, files ...*os.File) {
	release := func() {
		if token != "inbox" {
			store.Release(token)
		}
	}
	binary, err := os.Executable()
	if err != nil {
		release()
		return
	}
	cmd := exec.Command(binary, "_drain", token)
	cmd.ExtraFiles = files
	// A producer's recipe pin must not prevent an already accepted batch
	// from draining after an SDK-only rule change.
	cmd.Env = append(os.Environ(), "NODRAIL_CONFIG="+path, "NODRAIL_SDK_EXPECTED=")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err = cmd.Start(); err != nil {
		release()
		return
	}
	_ = cmd.Process.Release()
}

// A producer may send several records and an end in a single pipe write.
// Only consume a complete suffix already in memory. Never wait for another
// line: interactive producers can be waiting for this acknowledgement.
func bufferedFinish(r *bufio.Reader, first model.Observation, cfg *config.Config) []model.Observation {
	group := []model.Observation{first}
	if first.Op != "record" || r.Buffered() == 0 {
		return group
	}
	buf, _ := r.Peek(r.Buffered())
	for len(group) < 16 {
		raw, rest, complete := bytes.Cut(buf, []byte{'\n'})
		if !complete {
			break
		}
		o, err := input.Script(raw, cfg, time.Now().UTC())
		if err != nil || o.Run != first.Run || o.Attempt != first.Attempt || o.Op == "attempt.start" {
			break
		}
		group = append(group, o)
		if o.Op == "attempt.end" {
			_, _ = r.Discard(r.Buffered() - len(rest))
			return group
		}
		buf = rest
	}
	return group[:1]
}

func record(in io.Reader, enc *json.Encoder, cfg *config.Config, store *engine.Store, path string) int {
	r := bufio.NewReaderSize(in, input.MaxLine)
	result, line := 0, 0
	accepted := false
	for {
		raw, oversize, err := readLine(r)
		if err != nil && !errors.Is(err, io.EOF) {
			return max(result, 2)
		}
		if len(raw) == 0 && !oversize && errors.Is(err, io.EOF) {
			break
		}
		line++
		if !oversize && len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		var parseErr error
		acks := []engine.Ack{{Status: "rejected"}}
		if !store.CurrentGeneration() {
			// A pipe can stay open across an edit, even before another
			// process has rotated the state to the new projection.
			parseErr = engine.ErrGeneration
		} else if oversize {
			parseErr = input.Error("line_too_large")
			if stateErr := store.Reject(); stateErr != nil {
				result = 3
			}
		} else {
			o, observationErr := input.Script(raw, cfg, time.Now().UTC())
			parseErr = observationErr
			if parseErr == nil {
				var token string
				group := bufferedFinish(r, o, cfg)
				acks, token, parseErr = store.AdmitBatchAndReserve(group)
				if parseErr != nil {
					acks = make([]engine.Ack, len(group))
				} else if token != "" {
					startSender(store, path, token)
				}
			} else if stateErr := store.Reject(); stateErr != nil {
				result = 3
			}
		}
		if parseErr != nil {
			if errors.Is(parseErr, engine.ErrFull) || errors.Is(parseErr, engine.ErrState) || errors.Is(parseErr, engine.ErrGeneration) {
				result = 3
			}
		}
		for i, ack := range acks {
			if parseErr != nil {
				ack = engine.Ack{Status: "rejected", Code: code(parseErr)}
			}
			ack.Line = line + i
			response := struct {
				engine.Ack
				Hint string `json:"hint,omitempty"`
			}{Ack: ack}
			if ack.Status == "rejected" {
				result = max(result, 2)
				response.Hint = hint(ack.Code)
			}
			accepted = accepted || ack.Status == "accepted"
			if err := enc.Encode(response); err != nil {
				return 3
			}
		}
		line += len(acks) - 1
	}
	if accepted {
		wake(store, path)
	}
	return result
}

func readLine(r *bufio.Reader) ([]byte, bool, error) {
	var all []byte
	oversize := false
	for {
		block, err := r.ReadSlice('\n')
		if !oversize {
			if len(block) > 0 && block[len(block)-1] == '\n' {
				block = block[:len(block)-1]
			}
			if len(all)+len(block) > input.MaxLine {
				oversize = true
				all = nil
			} else {
				all = append(all, block...)
			}
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return all, oversize, err
		}
	}
}

func code(err error) string {
	var validation *config.ValidationError
	if errors.As(err, &validation) {
		return validation.Code
	}
	var invalid input.Error
	if errors.As(err, &invalid) {
		return invalid.Error()
	}
	for _, safe := range []error{engine.ErrState, engine.ErrFull, engine.ErrGeneration, engine.ErrIncomplete} {
		if errors.Is(err, safe) {
			return safe.Error()
		}
	}
	return "invalid_config"
}

func exitErr(stderr io.Writer, err error) int {
	name := code(err)
	var validation *config.ValidationError
	if errors.As(err, &validation) && validation.Path != "" {
		fmt.Fprintln(stderr, name, strings.TrimSpace(validation.Path))
		if strings.HasPrefix(validation.Path, "python.") {
			fmt.Fprintln(stderr, "Hint:", validation.Message)
		}
	} else {
		fmt.Fprintln(stderr, name)
	}
	if guidance := hint(name); guidance != "" {
		fmt.Fprintln(stderr, "Hint:", guidance)
	}
	if errors.Is(err, engine.ErrState) || errors.Is(err, engine.ErrGeneration) || errors.Is(err, engine.ErrIncomplete) {
		return 3
	}
	return 2
}
