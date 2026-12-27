package engine

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/gob"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
	"nodrail.local/observe/internal/model"
)

// One private inbox per config location. The publication lock never waits
// on the state lock, a receiver, or a previous consumer.
const inboxPrefix = "hook-v1-"
const maxHookBytes = 1 << 20

type hookRequest struct {
	Observation model.Observation
	Keys        map[string]string
	Revision    string
}

func (s *Store) openDir() (int, error) {
	return unix.Open(s.dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
}

func inboxNames(dir int) ([]string, error) {
	fd, err := unix.Openat(dir, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), "inbox")
	defer f.Close()
	names, err := f.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	out := names[:0]
	for _, name := range names {
		if strings.HasPrefix(name, inboxPrefix) {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out, nil
}

// The key is local, independent of the snapshot identity, and never sent.
// Only a publisher holding inbox.lock may initialize it.
func inboxCipher(dir int, create bool) (cipher.AEAD, error) {
	const name = "inbox.key"
	f, err := safeFile(dir, name, unix.O_RDONLY)
	if errors.Is(err, unix.ENOENT) && create {
		key := make([]byte, 32)
		if _, err = rand.Read(key); err != nil {
			return nil, err
		}
		if err = publishFile(dir, name, key, nil); err != nil {
			return nil, err
		}
		f, err = safeFile(dir, name, unix.O_RDONLY)
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	key, err := io.ReadAll(io.LimitReader(f, 33))
	if err != nil || len(key) != 32 {
		return nil, ErrState
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

// Called only with inbox.lock held. An interrupted write never appears in
// the ordered list. No request may be acknowledged before publication.
func publishFile(dir int, name string, data []byte, publisher *os.File) error {
	const stage = "inbox.staged"
	if err := unix.Unlinkat(dir, stage, 0); err != nil && !errors.Is(err, unix.ENOENT) {
		return err
	}
	f, err := safeFile(dir, stage, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL)
	if err != nil {
		return fmt.Errorf("stage open: %w", err)
	}
	defer f.Close()
	if _, err = f.Write(data); err != nil {
		_ = unix.Unlinkat(dir, stage, 0)
		return err
	}
	if err = unix.Renameat(dir, stage, dir, name); err != nil {
		return fmt.Errorf("rename: %w", err)
	}
	// Once visible the immutable entry is either in the inbox or in a
	// synced state commit. Never serialize every producer's fsync.
	if publisher != nil {
		publisher.Close()
	}
	if err = f.Sync(); err != nil {
		return fmt.Errorf("file sync: %w", err)
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = unix.Fsync(dir); err != nil {
		return fmt.Errorf("dir sync: %w", err)
	}
	return nil
}

func openInboxLock(dir int, name string) (*os.File, error) {
	f, err := safeFile(dir, name, unix.O_RDWR)
	if errors.Is(err, unix.ENOENT) {
		return safeFile(dir, name, unix.O_RDWR|unix.O_CREAT)
	}
	return f, err
}

func (s *Store) publishHook(dir int, o model.Observation) error {
	if s.generation == "" || (o.Adapter != "claude-code" && o.Adapter != "codex") {
		return ErrState
	}
	keys, rev := s.context()
	// The adapter already removed prompts, arguments and unshared fields.
	// Seal the projection including correlation inputs before writing any bytes.
	var buf bytes.Buffer
	if err := gob.NewEncoder(&buf).Encode(hookRequest{o, keys, rev}); err != nil {
		return err
	}
	lock, err := openInboxLock(dir, "inbox.lock")
	if err != nil {
		return fmt.Errorf("lock open: %w", err)
	}
	defer lock.Close()
	for {
		err = unix.Flock(int(lock.Fd()), unix.LOCK_EX)
		if !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		return fmt.Errorf("publish lock: %w", err)
	}
	names, err := inboxNames(dir)
	if err != nil {
		return fmt.Errorf("names: %w", err)
	}
	aead, err := inboxCipher(dir, len(names) == 0)
	if err != nil {
		return fmt.Errorf("key: %w", err)
	}
	size := buf.Len() + aead.Overhead()
	if size > maxHookBytes || len(names) >= s.cfg.Limits.QueueItems {
		return ErrFull
	}
	// Serialized publication order, including across wall-clock corrections.
	seq := time.Now().UnixNano()
	total := size
	for _, name := range names {
		parts := strings.Split(strings.TrimPrefix(name, inboxPrefix), "-")
		if len(parts) != 4 {
			return ErrState
		}
		n, err := strconv.ParseInt(parts[0], 10, 64)
		if err != nil {
			return ErrState
		}
		seq = max(seq, n+1)
		nbytes, err := strconv.Atoi(parts[1])
		if err != nil || nbytes < 1 || nbytes > maxHookBytes {
			return ErrState
		}
		total += nbytes
	}
	if total > s.cfg.Limits.QueueBytes {
		return ErrFull
	}
	id, err := s.id(16)
	if err != nil {
		return err
	}
	name := fmt.Sprintf("%s%019d-%d-%s-%s", inboxPrefix, seq, size, id, s.generation)
	return publishFile(dir, name, aead.Seal(nil, nil, buf.Bytes(), []byte(name)), lock)
}

func readHook(dir int, name string, aead cipher.AEAD) (hookRequest, error) {
	var r hookRequest
	f, err := safeFile(dir, name, unix.O_RDONLY)
	if err != nil {
		return r, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxHookBytes+1))
	if err != nil || len(data) > maxHookBytes {
		return r, ErrState
	}
	data, err = aead.Open(nil, nil, data, []byte(name))
	if err != nil {
		return r, ErrState
	}
	err = gob.NewDecoder(bytes.NewReader(data)).Decode(&r)
	return r, err
}

func (s *Store) inboxFailure(create bool) bool { return s.inboxMarker("inbox-write-failed", create) }
func (s *Store) inboxDelayed(create bool) bool { return s.inboxMarker("inbox-delayed", create) }
func (s *Store) inboxMarker(name string, create bool) bool {
	dir, err := s.openDir()
	if err != nil {
		return true
	}
	defer unix.Close(dir)
	flags := unix.O_RDONLY
	if create {
		flags |= unix.O_CREAT
	}
	f, err := safeFile(dir, name, flags)
	if err != nil {
		return !errors.Is(err, unix.ENOENT)
	}
	f.Close()
	return true
}

// A successful publication needs no acknowledgement from a consumer. The
// elected hook passes the drain lock to its detached worker across exec.
func (s *Store) AdmitHook(o model.Observation) (*os.File, error) {
	dir, err := s.openDir()
	if err != nil {
		return nil, ErrState
	}
	defer unix.Close(dir)
	err = s.publishHook(dir, o)
	if err == ErrFull && o.Usage != nil && len(o.Usage.Requests) > 0 {
		// The counts are optional. The event is not.
		o.Usage = &model.Usage{}
		err = s.publishHook(dir, o)
	}
	if err != nil {
		s.inboxFailure(true)
		return nil, err
	}
	leader, err := openInboxLock(dir, "inbox.drain")
	if err != nil {
		return nil, err
	}
	for {
		err = unix.Flock(int(leader.Fd()), unix.LOCK_EX|unix.LOCK_NB)
		if !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		leader.Close()
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, nil
		}
		return nil, err
	}
	return leader, nil
}

func (s *Store) inboxStatus(d *state, out *Summary) error {
	dir, err := s.openDir()
	if err != nil {
		return ErrState
	}
	defer unix.Close(dir)
	names, err := inboxNames(dir)
	if err != nil {
		return ErrState
	}
	for _, name := range names {
		if d.InboxApplied[name] {
			continue
		}
		if strings.HasSuffix(name, "-"+s.generation) {
			out.InboxPending++
		} else {
			out.InboxHeld++
		}
	}
	out.InboxWriteFailed = s.inboxFailure(false)
	out.InboxDelayed = s.inboxDelayed(false)
	return nil
}

// RecoverPublished is for a detached hook worker. Its inherited endpoint
// may be obsolete before it first runs. It can initialize empty state but
// only an explicit foreground operation may replace an existing generation.
func (s *Store) RecoverPublished(ctx context.Context) error {
	s.attached.Store(true)
	return s.RecoverInbox(ctx)
}

func (s *Store) RecoverInbox(ctx context.Context) error {
	deadline := time.Now().Add(4 * time.Second)
	if end, ok := ctx.Deadline(); ok && end.Before(deadline) {
		deadline = end
	}
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		started := time.Now()
		err := s.promote(deadline)
		if time.Since(started) > time.Duration(s.cfg.Limits.LockMS)*time.Millisecond {
			s.inboxDelayed(true)
		}
		if err == ErrFull {
			return nil
		}
		if err != nil {
			return err
		}
		dir, err := s.openDir()
		if err != nil {
			return ErrState
		}
		names, err := inboxNames(dir)
		unix.Close(dir)
		if err != nil {
			return ErrState
		}
		if !slices.ContainsFunc(names, func(n string) bool { return strings.HasSuffix(n, "-"+s.generation) }) {
			return nil
		}
		if time.Now().After(deadline) {
			return ErrIncomplete
		}
	}
}

func (s *Store) promote(deadline time.Time) error {
	dir, err := s.openDir()
	if err != nil {
		return ErrState
	}
	defer unix.Close(dir)
	names, err := inboxNames(dir)
	if err != nil {
		return ErrState
	}
	if len(names) == 0 {
		return nil
	}
	// Queue pressure rolls back the entire snapshot. Retry smaller prefixes
	// without removing any file until a snapshot containing its ID is durable.
	for limit := 256; limit >= 1; limit /= 2 {
		err = s.transactionUntil(true, deadline, func(d *state, now time.Time) (bool, error) {
			names, err := inboxNames(dir)
			if err != nil {
				return false, ErrState
			}
			if len(names) == 0 {
				return false, nil
			}
			aead, err := inboxCipher(dir, false)
			if err != nil {
				return false, ErrState
			}
			applied := make(map[string]bool)
			for _, name := range names {
				if d.InboxApplied[name] {
					d.retire = append(d.retire, name)
					continue
				}
				if !strings.HasSuffix(name, "-"+s.generation) {
					continue
				}
				if len(applied) >= limit {
					continue
				}
				r, err := readHook(dir, name, aead)
				if err != nil {
					return false, ErrState
				}
				if now.Sub(r.Observation.Observed) >= time.Duration(s.cfg.Limits.TTLSeconds)*time.Second {
					d.Counters["inbox_expired"]++
					d.Counters["dropped"]++
				} else {
					var ack Ack
					if _, err = s.applyObservation(d, now, r.Observation, r.Keys, r.Revision, &ack); err != nil {
						return false, err
					}
					d.Counters["inbox_processed"]++
				}
				applied[name] = true
				d.retire = append(d.retire, name)
			}
			if len(d.retire) == 0 {
				return false, nil
			}
			for _, name := range d.retire {
				applied[name] = true
			}
			d.InboxApplied = applied
			return true, nil
		})
		if err == ErrFull {
			continue
		}
		if err != nil {
			return err
		}
		return nil
	}
	return ErrFull
}
