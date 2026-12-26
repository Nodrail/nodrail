package engine

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/model"
)

var (
	ErrState       = errors.New("state_unavailable")
	errLockTimeout = fmt.Errorf("lock timeout: %w", ErrState)
	ErrGeneration  = errors.New("generation_changed")
	ErrFull        = errors.New("queue_full")
)

type Store struct {
	attached                       atomic.Bool
	cfg                            *config.Config
	dir, path, generation, version string
	now                            func() time.Time
	random                         io.Reader
	Endpoint                       *url.URL
}

type state struct {
	InboxApplied         map[string]bool `json:",omitempty"`
	retire               []string
	Secret               string `json:"-"`
	Instance, Generation string
	Intervals            map[string]interval
	Seen                 map[string]seen
	Cursors              map[string]time.Time
	Queue                []batch
	Worker               string
	WorkerUntil          time.Time
	Counters             map[string]int64
	Last                 string
	Models               []string `json:",omitempty"`
}

type interval struct {
	Prompt, Previous string       `json:",omitempty"`
	Stops            []string     `json:",omitempty"`
	Claim            *nativeClaim `json:",omitempty"`
	Match            string       `json:",omitempty"`
	Receipt          bool         `json:",omitempty"`
	Evidence         bool         `json:",omitempty"`
	Stage            string       `json:",omitempty"`
	StageRef         string       `json:",omitempty"`
	UsageFrom        time.Time    `json:",omitzero"`

	Owner                                                                                               string
	Run, Ref, Kind, Trace, Span, Parent, ParentRef, Actor, Caller, ParentKind, Revision, ToolName, Turn string
	Flags                                                                                               byte
	Keys                                                                                                map[string]string
	Start, Seen                                                                                         time.Time
	Closed                                                                                              bool
	Links                                                                                               []model.SpanLink
}
type seen struct {
	Fingerprint string
	At          time.Time
	Ack         Ack
}
type batch struct {
	Event        string `json:",omitempty"`
	ID, Signal   string
	Payload      []byte
	Created, Due time.Time
	Attempts     int
	Claim        string
	Lease        time.Time
}

func Open(cfg *config.Config, path, base, version string, endpoint *url.URL) (*Store, error) {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, ErrState
	}
	path, err = filepath.Abs(real)
	if err != nil {
		return nil, ErrState
	}
	if base == "" {
		base = os.Getenv("XDG_STATE_HOME")
		if base == "" {
			home, err := os.UserHomeDir()
			if err != nil {
				return nil, ErrState
			}
			base = filepath.Join(home, ".local", "state")
		}
		base = filepath.Join(base, "nodrail-observe")
	}
	if !filepath.IsAbs(base) {
		return nil, ErrState
	}
	if workspace := os.Getenv("NODRAIL_ROOT"); filepath.IsAbs(workspace) {
		if resolved, err := filepath.EvalSymlinks(workspace); err == nil {
			workspace = resolved
		}
		if relative, err := filepath.Rel(filesystemPath(workspace), filesystemPath(base)); err == nil &&
			relative != ".." && !strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
			return nil, ErrState
		}
	}
	if err := ensurePrivateDir(base); err != nil {
		return nil, ErrState
	}
	// Each trusted config location has one current generation. A project
	// change retires its previous state instead of leaving an orphan spool.
	namespace := sha256.Sum256([]byte(path))
	dir := filepath.Join(base, hex.EncodeToString(namespace[:16]))
	if err := ensurePrivateDir(dir); err != nil {
		return nil, ErrState
	}
	generation, err := generationOf(cfg, endpoint)
	if err != nil {
		return nil, ErrState
	}
	return &Store{cfg: cfg, dir: dir, path: path, generation: generation, version: version, now: time.Now, random: rand.Reader, Endpoint: endpoint}, nil
}

func generationOf(cfg *config.Config, endpoint *url.URL) (string, error) {
	if endpoint == nil {
		return "", nil
	}
	configBytes, err := json.Marshal(cfg)
	if err != nil {
		return "", err
	}
	digest := sha256.New()
	digest.Write(configBytes)
	digest.Write([]byte{0})
	digest.Write([]byte(endpoint.String()))
	return hex.EncodeToString(digest.Sum(nil)), nil
}

func ensurePrivateDir(dir string) error {
	dir = filesystemPath(dir)
	fd, err := unix.Open("/", unix.O_DIRECTORY|unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer func() { unix.Close(fd) }()
	for part := range strings.SplitSeq(strings.TrimPrefix(dir, "/"), "/") {
		if part == "" {
			continue
		}
		flags := unix.O_DIRECTORY | unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_CLOEXEC
		next, err := unix.Openat(fd, part, flags, 0)
		if errors.Is(err, unix.ENOENT) {
			if err = unix.Mkdirat(fd, part, 0700); err != nil && !errors.Is(err, unix.EEXIST) {
				return err
			}
			next, err = unix.Openat(fd, part, flags, 0)
		}
		if err != nil {
			return err
		}
		unix.Close(fd)
		fd = next
	}
	var stat unix.Stat_t
	if unix.Fstat(fd, &stat) != nil || stat.Mode&0777 != 0700 || int(stat.Uid) != os.Geteuid() {
		return ErrState
	}
	return nil
}

func filesystemPath(dir string) string {
	dir = filepath.Clean(dir)
	// macOS exposes these OS-owned aliases. An exact filesystem check limits
	// the exception to the standard targets.
	for _, alias := range []string{"/tmp", "/var"} {
		if strings.HasPrefix(dir, alias+"/") {
			if dest, err := os.Readlink(alias); err == nil && (dest == "private"+alias || dest == "/private"+alias) {
				dir = "/private" + dir
			}
		}
	}
	return dir
}

func safeFile(dirFD int, name string, flags int) (*os.File, error) {
	// On macOS concurrent O_CREAT opens of the same private lock can
	// transiently return ENOENT even when its parent is already open.
	// Retry only the open, never a possibly published observation.
	var fd int
	var err error
	for attempt := 0; ; attempt++ {
		fd, err = unix.Openat(dirFD, name, flags|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0600)
		if err == nil || attempt >= 15 || !(errors.Is(err, unix.EINTR) || flags&unix.O_CREAT != 0 && errors.Is(err, unix.ENOENT)) {
			break
		}
		time.Sleep(250 * time.Microsecond)
	}
	if err != nil {
		return nil, err
	}
	var stat unix.Stat_t
	if err := unix.Fstat(fd, &stat); err != nil || stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Mode&0777 != 0600 || int(stat.Uid) != os.Geteuid() || stat.Nlink != 1 {
		unix.Close(fd)
		return nil, ErrState
	}
	return os.NewFile(uintptr(fd), name), nil
}

// A timed-out hook cannot update the locked snapshot. An empty, sticky
// marker reports at least one such loss without a second lock or a raw spool.
// Concurrent failures can safely create the same file. It is not a count.
func (s *Store) hookTimeoutMarker(create bool) bool {
	dir, err := unix.Open(s.dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return false
	}
	defer unix.Close(dir)
	flags := unix.O_RDONLY
	if create {
		flags = unix.O_WRONLY | unix.O_CREAT
	}
	f, err := safeFile(dir, "hook-lock-timeout", flags)
	if err != nil {
		return false
	}
	f.Close()
	return true
}

func (s *Store) transaction(rotate bool, apply func(*state, time.Time) (bool, error)) error {
	return s.transactionUntil(rotate, s.lockDeadline(), apply)
}

func (s *Store) lockDeadline() time.Time {
	return time.Now().Add(time.Duration(s.cfg.Limits.LockMS) * time.Millisecond)
}

func (s *Store) transactionUntil(rotate bool, deadline time.Time, apply func(*state, time.Time) (bool, error)) error {
	dir, err := unix.Open(s.dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return ErrState
	}
	defer unix.Close(dir)
	// Startup and contention share the configured wait budget. A concurrent
	// first open may transiently fail even with O_CREAT.
	var lock *os.File
	for {
		if lock == nil {
			lock, err = safeFile(dir, "lock", unix.O_RDWR|unix.O_CREAT)
			if err == nil {
				defer lock.Close()
			} else if !errors.Is(err, unix.ENOENT) && !errors.Is(err, unix.EINTR) {
				return ErrState
			}
		}
		if lock != nil {
			err = unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB)
			if err == nil {
				break
			}
			if !errors.Is(err, unix.EWOULDBLOCK) && !errors.Is(err, unix.EINTR) {
				return ErrState
			}
		}
		if remaining := time.Until(deadline); remaining > 0 {
			time.Sleep(min(remaining, 250*time.Microsecond))
		} else {
			return errLockTimeout
		}
	}
	now := s.now().UTC()
	var data state
	file, err := safeFile(dir, "state.json", unix.O_RDONLY)
	if err == nil {
		err = json.NewDecoder(io.LimitReader(file, 256<<20)).Decode(&data)
		file.Close()
	}
	if err != nil && !errors.Is(err, unix.ENOENT) {
		return ErrState
	}
	if data.Generation != "" && (data.Counters == nil || data.Intervals == nil || data.Seen == nil || data.Cursors == nil) {
		return ErrState
	}
	if s.generation == "" {
		// Read-only status without an endpoint cannot safely project or
		// expire pending observations for an unidentified destination.
		if data.Counters == nil {
			data.Counters = map[string]int64{}
		}
		_, err := apply(&data, now)
		return err
	}
	if data.Generation != s.generation && s.generation != "" && !rotate {
		return ErrGeneration
	}
	if s.generation != "" {
		data.Secret, err = s.identity(dir, data.Generation == "")
		if err != nil {
			return ErrState
		}
	}
	changed := s.generation != "" && data.Generation != s.generation
	// A producer may rotate a previous generation on first use. A
	// long-lived producer cannot rotate back after somebody replaced it.
	if changed && data.Generation != "" && (s.attached.Load() || !s.CurrentGeneration()) {
		return ErrGeneration
	}
	s.attached.Store(true)
	if changed {
		if !rotate {
			return ErrGeneration
		}
		counters := data.Counters
		if counters == nil {
			counters = map[string]int64{}
		}
		counters["stale"] += int64(len(data.Queue))
		counters["dropped"] += int64(len(data.Queue))
		for _, v := range data.Intervals {
			if !v.Closed {
				s.abandon(&data, v, now, "generation_changed")
			}
		}
		instance, err := s.id(16)
		if err != nil {
			return ErrState
		}
		data = state{Secret: data.Secret, Instance: instance, Generation: s.generation, InboxApplied: data.InboxApplied,
			Intervals: map[string]interval{}, Seen: map[string]seen{}, Cursors: map[string]time.Time{}, Counters: counters}
	}
	changed = s.expire(&data, now) || changed
	dirty, err := apply(&data, now)
	if err != nil {
		return err
	}
	if !dirty && !changed {
		return nil
	}
	// Fixed staging filename is safe under the lock and can be removed after a crash.
	if err := unix.Unlinkat(dir, "staged", 0); err != nil && !errors.Is(err, unix.ENOENT) {
		return ErrState
	}
	file, err = safeFile(dir, "staged", unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL)
	if err != nil {
		return ErrState
	}
	defer unix.Unlinkat(dir, "staged", 0)
	writeErr := json.NewEncoder(file).Encode(&data)
	syncErr := file.Sync()
	closeErr := file.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil {
		return ErrState
	}
	if err := unix.Renameat(dir, "staged", dir, "state.json"); err != nil {
		return ErrState
	}
	// Once renamed, acknowledge the transaction even if the filesystem does not support directory fsync.
	if unix.Fsync(dir) == nil {
		// A crash here leaves both copies. InboxApplied is in the same commit
		// as interval state and the outbound batches, even for ID-less hooks.
		for _, name := range data.retire {
			if err := unix.Unlinkat(dir, name, 0); err != nil && !errors.Is(err, unix.ENOENT) {
				return ErrState
			}
		}
		if len(data.retire) > 0 {
			if err := unix.Fsync(dir); err != nil {
				return ErrState
			}
		}
	} else if len(data.retire) > 0 {
		return ErrState
	}
	return nil
}

func (s *Store) identity(dir int, create bool) (string, error) {
	file, err := safeFile(dir, "identity", unix.O_RDONLY)
	if err == nil {
		defer file.Close()
		value, err := io.ReadAll(io.LimitReader(file, 65))
		if err != nil || len(value) != 64 {
			return "", ErrState
		}
		if _, err = hex.DecodeString(string(value)); err != nil {
			return "", ErrState
		}
		return string(value), nil
	}
	if !create || !errors.Is(err, unix.ENOENT) {
		return "", ErrState
	}
	id, err := s.id(32)
	if err != nil {
		return "", err
	}
	_ = unix.Unlinkat(dir, "identity-stage", 0)
	file, err = safeFile(dir, "identity-stage", unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL)
	if err != nil {
		return "", err
	}
	defer unix.Unlinkat(dir, "identity-stage", 0)
	_, writeErr := io.WriteString(file, id)
	syncErr := file.Sync()
	closeErr := file.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil {
		return "", ErrState
	}
	if err = unix.Renameat(dir, "identity-stage", dir, "identity"); err != nil {
		return "", err
	}
	_ = unix.Fsync(dir)
	return id, nil
}

func (s *Store) id(bytes int) (string, error) {
	buf := make([]byte, bytes)
	for range 4 {
		if _, err := io.ReadFull(s.random, buf); err != nil {
			return "", ErrState
		}
		result := hex.EncodeToString(buf)
		if strings.Trim(result, "0") != "" {
			return result, nil
		}
	}
	return "", ErrState
}

func opaque(secret string, parts ...string) string {
	h := hmac.New(sha256.New, []byte(secret))
	for _, p := range parts {
		fmt.Fprintf(h, "%d:", len(p))
		h.Write([]byte(p))
	}
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func (s *Store) expire(d *state, now time.Time) bool {
	cutoff := now.Add(-time.Duration(s.cfg.Limits.TTLSeconds) * time.Second)
	changed := false
	var leased map[string]bool
	for i := 0; i < len(d.Queue); {
		if q := d.Queue[i]; q.Lease.After(now) && q.Event != "" {
			if leased == nil {
				leased = make(map[string]bool)
			}
			leased[q.Event] = true
		}
		if d.Queue[i].Created.After(cutoff) || d.Queue[i].Lease.After(now) {
			i++
			continue
		}
		d.Queue = append(d.Queue[:i], d.Queue[i+1:]...)
		d.Counters["expired"]++
		d.Counters["dropped"]++
		changed = true
	}
	for key, v := range d.Seen {
		if !v.At.After(cutoff) && !leased[key] {
			delete(d.Seen, key)
			changed = true
		}
	}
	for key, v := range d.Intervals {
		if !v.Seen.After(cutoff) {
			delete(d.Intervals, key)
			if !v.Closed {
				s.abandon(d, v, now, "expired")
			}
			changed = true
		}
	}
	return changed
}

func queueBytes(queue []batch) int {
	total := 0
	for _, b := range queue {
		total += len(b.Payload)
	}
	return total
}
