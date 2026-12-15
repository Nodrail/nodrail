package engine

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"nodrail.local/observe/internal/model"
)

func TestInboxIntegrity(t *testing.T) {
	s, clock := testStore(t)
	dir, err := s.openDir()
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(dir)
	o := model.Observation{Adapter: "claude-code", Run: "hidden-session", Op: "session.start", At: *clock, Observed: *clock}
	s.cfg.Limits.QueueItems = 1
	if err = s.publishHook(dir, o); err != nil {
		t.Fatal(err)
	}
	names, err := inboxNames(dir)
	if err != nil || len(names) != 1 {
		t.Fatal(err, names)
	}
	file := filepath.Join(s.dir, names[0])
	data, err := os.ReadFile(file)
	if err != nil || bytes.Contains(data, []byte(o.Run)) {
		t.Fatal("plaintext session in inbox")
	}
	if _, err = s.AdmitHook(o); !errors.Is(err, ErrFull) {
		t.Fatal(err)
	}
	status, err := s.Status()
	if err != nil || !status.InboxWriteFailed || status.InboxPending != 1 {
		t.Fatal(status, err)
	}
	bad := bytes.Clone(data)
	bad[len(bad)-1] ^= 1
	if err = os.WriteFile(file, bad, 0600); err != nil {
		t.Fatal(err)
	}
	if err = s.RecoverInbox(context.Background()); !errors.Is(err, ErrState) {
		t.Fatal(err)
	}
	if len(pending(t, s)) != 0 {
		t.Fatal("corrupt event applied")
	}
	if err = os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = s.RecoverInbox(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(pending(t, s)) != 1 {
		t.Fatal("failed to restore valid event")
	}
	// A second observation waits for space instead of being counted as lost.
	o.Run = "other"
	if err = s.publishHook(dir, o); err != nil {
		t.Fatal(err)
	}
	if err = s.RecoverInbox(context.Background()); err != nil {
		t.Fatal(err)
	}
	status, err = s.Status()
	if err != nil || status.Pending != 1 || status.InboxPending != 1 || status.Counters["dropped"] != 0 {
		t.Fatal(status, err)
	}
	if err = s.transaction(false, func(d *state, _ time.Time) (bool, error) { d.Queue = nil; return true, nil }); err != nil {
		t.Fatal(err)
	}
	if err = s.RecoverInbox(context.Background()); err != nil {
		t.Fatal(err)
	}
	status, err = s.Status()
	if err != nil || status.InboxPending != 0 || status.Counters["accepted"] != 2 {
		t.Fatal(status, err)
	}
}

func TestInboxBoundedAndExpiry(t *testing.T) {
	s, clock := testStore(t)
	dir, err := s.openDir()
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(dir)
	o := model.Observation{Adapter: "codex", Run: "session", Op: "session.start", At: *clock, Observed: *clock}
	limit := s.cfg.Limits.QueueBytes
	s.cfg.Limits.QueueBytes = 1
	if err = s.publishHook(dir, o); !errors.Is(err, ErrFull) {
		t.Fatal(err)
	}
	s.cfg.Limits.QueueBytes = limit
	if err = s.publishHook(dir, o); err != nil {
		t.Fatal(err)
	}
	*clock = clock.Add(25 * time.Hour)
	if err = s.RecoverInbox(context.Background()); err != nil {
		t.Fatal(err)
	}
	status, err := s.Status()
	if err != nil || status.InboxPending != 0 || status.Pending != 0 || status.Counters["inbox_expired"] != 1 || status.Counters["dropped"] != 1 {
		t.Fatal(status, err)
	}
}

func TestInboxReplaysContinuationsInPublicationOrder(t *testing.T) {
	s, clock := testStore(t)
	host := s.cfg.Hosts["claude-code"]
	host.Continuations = "ordered"
	s.cfg.Hosts["claude-code"] = host
	dir, err := s.openDir()
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(dir)
	for i, op := range []string{"session.start", "attempt.start", "attempt.end", "attempt.start", "attempt.end"} {
		*clock = clock.Add(time.Second)
		o := model.Observation{Adapter: "claude-code", Run: "session", Op: op, At: *clock, Observed: *clock}
		if i != 0 {
			o.Actor = "worker"
			o.MatchDigest = "name"
			o.Attempt = "same"
		}
		if i == 2 {
			o.StopDigest = "one"
		}
		if i == 4 {
			o.StopDigest = "two"
		}
		if err = s.publishHook(dir, o); err != nil {
			t.Fatal(err)
		}
	}
	if err = s.RecoverInbox(context.Background()); err != nil {
		t.Fatal(err)
	}
	status, err := s.Status()
	if err != nil || status.Counters["native_attempts_completed"] != 2 || status.Counters["native_continuations_completed"] != 1 {
		t.Fatal(status, err)
	}
}
