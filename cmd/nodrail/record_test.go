package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/engine"
	"nodrail.local/observe/internal/input"
)

const finishRows = `{"op":"record","run":"r","attempt":"a","id":"usage","at":"2026-01-01T00:00:01Z","source":"effort_reading","data":{"units":0}}
{"op":"record","run":"r","attempt":"a","id":"report","at":"2026-01-01T00:00:01Z","source":"report","data":{"decision":"redo","issues":1}}
{"op":"record","run":"r","attempt":"a","id":"probe","at":"2026-01-01T00:00:01Z","source":"probe","data":{"outcome":"blocked"}}
{"op":"end","run":"r","attempt":"a","id":"end","at":"2026-01-01T00:00:01Z"}
`

type brokenReply struct{ calls int }

func (w *brokenReply) Write(b []byte) (int, error) {
	w.calls++
	if w.calls == 2 {
		return 0, io.ErrClosedPipe
	}
	return len(b), nil
}

func openAttempt(t *testing.T, extra string) (*config.Config, *engine.Store, string) {
	t.Helper()
	t.Setenv("NODRAIL_STATE_DIR", filepath.Join(t.TempDir(), "state"))
	t.Setenv("NODRAIL_ROOT", "")
	t.Setenv("NODRAIL_OTLP_ENDPOINT", "http://127.0.0.1:12345")
	path := "../../testdata/nodrail.yaml"
	if extra != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		path = filepath.Join(t.TempDir(), "config.yaml")
		if err := os.WriteFile(path, append(raw, extra...), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cfg, s, err := load(path, true, false)
	if err != nil {
		t.Fatal(err)
	}
	start, err := input.Script([]byte(`{"op":"start","id":"start","actor":"maker","run":"r","attempt":"a","at":"2026-01-01T00:00:00Z"}`), cfg, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	// Hold the worker reservation to inspect local durability without sending.
	_, token, err := s.AdmitAndReserve(start)
	if err != nil || token == "" {
		t.Fatalf("reserve: %v", err)
	}
	t.Cleanup(func() { s.Release(token) })
	return cfg, s, path
}

func TestRecordInterruptedReplyKeepsFinish(t *testing.T) {
	cfg, s, path := openAttempt(t, "")
	if rc := record(strings.NewReader(finishRows), json.NewEncoder(&brokenReply{}), cfg, s, path); rc != 3 {
		t.Fatalf("reply error: %d", rc)
	}
	before, err := s.Status()
	if err != nil || before.Active != 0 || before.Counters["accepted"] != 5 {
		t.Fatalf("partial finish after interrupted reply: %+v %v", before, err)
	}
	var out bytes.Buffer
	if rc := record(strings.NewReader(finishRows), json.NewEncoder(&out), cfg, s, path); rc != 0 {
		t.Fatal(rc, out.String())
	}
	dec := json.NewDecoder(&out)
	for n := 1; n <= 4; n++ {
		var ack engine.Ack
		if err := dec.Decode(&ack); err != nil || ack.Status != "duplicate" || ack.Line != n {
			t.Fatalf("ack %d: %+v %v", n, ack, err)
		}
	}
	after, err := s.Status()
	if err != nil || after.Pending != before.Pending || after.Counters["accepted"] != 5 {
		t.Fatal(after, err)
	}
}

func TestRecordFinishRollsBackOnQueuePressure(t *testing.T) {
	// Enough space for the first two records, but not the complete finish.
	cfg, s, path := openAttempt(t, "\nlimits:\n  queue_items: 5\n")
	before, err := s.Status()
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if rc := record(strings.NewReader(finishRows), json.NewEncoder(&out), cfg, s, path); rc != 3 {
		t.Fatal(rc, out.String())
	}
	dec := json.NewDecoder(&out)
	for n := 1; n <= 4; n++ {
		var ack engine.Ack
		if err := dec.Decode(&ack); err != nil || ack.Status != "rejected" || ack.Code != "queue_full" || ack.Line != n {
			t.Fatalf("ack %d: %+v %v", n, ack, err)
		}
	}
	after, err := s.Status()
	if err != nil || after.Pending != before.Pending || after.Active != 1 || after.Counters["accepted"] != 1 || after.Counters["dropped"] != 4 {
		t.Fatal(after, err)
	}
}

func TestFinishLookaheadLeavesUnrelatedLinesUnread(t *testing.T) {
	cfg, _, _ := openAttempt(t, "")
	line, tail, _ := strings.Cut(finishRows, "\n")
	first, err := input.Script([]byte(line), cfg, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	for _, rest := range []string{"", strings.TrimSuffix(tail, "\n"), "{bad}\n" + tail, strings.Replace(tail, `"attempt":"a"`, `"attempt":"b"`, 1), strings.Replace(tail, `"run":"r"`, `"run":"s"`, 1)} {
		r := bufio.NewReader(strings.NewReader(rest))
		_, _ = r.Peek(len(rest))
		if got := bufferedFinish(r, first, cfg); len(got) != 1 || r.Buffered() != len(rest) {
			t.Fatalf("consumed incomplete or unrelated group: %d", len(got))
		}
	}
}
