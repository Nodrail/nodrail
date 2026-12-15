package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"strings"
	"time"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/engine"
	"nodrail.local/observe/internal/input"
)

type commandOptions struct {
	op, name string
	flags    map[string]string
	export   bool
}

func (opts commandOptions) value(key, env string) string {
	if v, ok := opts.flags[key]; ok {
		return v
	}
	return os.Getenv(env)
}

func options(command string, args []string) (commandOptions, error) {
	opts := commandOptions{flags: map[string]string{}}
	const invalid = input.Error("invalid_arguments")
	allowed := map[string]bool{"--config": true}
	switch command {
	case "schema":
		if len(args) == 0 || args[0] == "" || strings.HasPrefix(args[0], "-") {
			return opts, invalid
		}
		opts.name, args = args[0], args[1:]
	case "stage":
		if len(args) < 2 || (args[0] != "start" && args[0] != "end") {
			return opts, invalid
		}
		opts.op, opts.name, args = args[0], args[1], args[2:]
		if opts.op == "start" {
			allowed["--parent"], allowed["--actor"], allowed["--traceparent"] = true, true, true
		}
	case "receipt":
		if len(args) == 0 {
			return opts, invalid
		}
		opts.op, opts.name, args = "record", args[0], args[1:]
		allowed["--data"] = true
	}
	if opts.op != "" {
		allowed["--run"], allowed["--attempt"] = true, true
	}
	for len(args) > 0 {
		if command == "status" && args[0] == "--export" && !opts.export {
			opts.export = true
			args = args[1:]
			continue
		}
		if len(args) < 2 || !allowed[args[0]] || args[1] == "" {
			return opts, invalid
		}
		opts.flags[strings.TrimPrefix(args[0], "--")] = args[1]
		delete(allowed, args[0])
		args = args[2:]
	}
	return opts, nil
}

func instrument(opts commandOptions, stdin io.Reader, enc *json.Encoder, stderr io.Writer, cfg *config.Config, store *engine.Store, path string) int {
	run := opts.value("run", "NODRAIL_RUN")
	attempt := opts.value("attempt", "NODRAIL_ATTEMPT")
	obj := map[string]any{"op": opts.op, "id": randomID()}
	switch opts.op {
	case "start":
		// A new child must never silently reuse the caller's occurrence.
		attempt = opts.flags["attempt"]
		parent, remote := opts.flags["parent"], opts.flags["traceparent"]
		if parent == "" && remote == "" {
			parent, remote = os.Getenv("NODRAIL_PARENT"), os.Getenv("TRACEPARENT")
		}
		if parent != "" {
			if run == "" || remote != "" {
				return exitErr(stderr, input.Error("invalid_parent"))
			}
			obj["parent"] = parent
		}
		if remote != "" {
			obj["traceparent"] = remote
		}
		if run == "" {
			run = randomID()
		}
		if attempt == "" {
			attempt = randomID()
		}
		obj["actor"], obj["stage"] = opts.value("actor", "NODRAIL_ACTOR"), opts.name
	case "record":
		if run == "" || attempt == "" {
			return exitErr(stderr, input.Error("invalid_identity"))
		}
		src, ok := cfg.Sources[opts.name]
		if !ok || src.Class != "receipt" {
			return exitErr(stderr, input.Error("invalid_receipt"))
		}
		raw := []byte(opts.flags["data"])
		if len(raw) == 0 {
			var err error
			raw, err = io.ReadAll(io.LimitReader(stdin, input.MaxLine+1))
			if err != nil {
				return exitErr(stderr, input.Error("read_error"))
			}
		}
		if len(raw) > input.MaxLine {
			return exitErr(stderr, input.Error("line_too_large"))
		}
		data, err := input.Object(raw)
		if err != nil {
			return exitErr(stderr, err)
		}
		obj["source"], obj["data"] = opts.name, data
	case "end":
		if _, ok := cfg.Stages[opts.name]; !ok {
			return exitErr(stderr, input.Error("unknown_stage"))
		}
	}
	now := time.Now().UTC()
	obj["at"], obj["run"], obj["attempt"] = now.Format(time.RFC3339Nano), run, attempt
	raw, err := json.Marshal(obj)
	if err != nil {
		return exitErr(stderr, input.Error("invalid_data"))
	}
	o, err := input.Script(raw, cfg, now)
	if err != nil {
		return exitErr(stderr, err)
	}
	o.RequireStage = true
	if opts.op == "end" {
		o.Stage = opts.name
	}
	ack, token, err := store.AdmitAndReserve(o)
	if err != nil {
		return exitErr(stderr, err)
	}
	if ack.Status != "accepted" {
		return exitErr(stderr, input.Error(ack.Code))
	}
	if token != "" {
		startSender(store, path, token)
	}
	var result any = ack
	if opts.op == "start" {
		result = map[string]any{"ack": ack, "context": map[string]string{"run": run, "attempt": attempt}, "traceparent": ack.Traceparent}
	}
	if enc.Encode(result) != nil {
		return exitErr(stderr, input.Error("output_error"))
	}
	return 0
}

func randomID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("random source unavailable")
	}
	return hex.EncodeToString(b[:])
}
