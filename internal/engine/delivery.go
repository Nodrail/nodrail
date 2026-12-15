package engine

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"time"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/transport"
)

type Summary struct {
	InboxDelayed        bool             `json:"inbox_delayed,omitempty"`
	InboxPending        int              `json:"inbox_pending"`
	InboxHeld           int              `json:"inbox_held"`
	InboxWriteFailed    bool             `json:"inbox_write_failed,omitempty"`
	HookLockTimeoutSeen bool             `json:"hook_lock_timeout_seen,omitempty"`
	Pending             int              `json:"pending"`
	Bytes               int              `json:"pending_bytes"`
	OldestMS            int64            `json:"oldest_ms"`
	Inflight            int              `json:"inflight"`
	Retrying            int              `json:"retrying"`
	Active              int              `json:"active_intervals"`
	Deferred            int              `json:"deferred"`
	Draining            bool             `json:"draining"`
	Counters            map[string]int64 `json:"counters"`
	Last                string           `json:"last_result,omitempty"`
}

func summarize(d *state, now time.Time) Summary {
	result := Summary{Pending: len(d.Queue), Bytes: queueBytes(d.Queue), Counters: d.Counters, Last: d.Last, Draining: d.WorkerUntil.After(now)}
	for _, v := range d.Intervals {
		if !v.Closed {
			result.Active++
		}
	}
	for _, v := range d.Queue {
		result.OldestMS = max(result.OldestMS, now.Sub(v.Created).Milliseconds())
		if v.Lease.After(now) {
			result.Inflight++
		}
		if v.Attempts > 0 {
			result.Retrying++
		}
		if v.Due.After(now) || v.Lease.After(now) {
			result.Deferred++
		}
	}
	return result
}

func (s *Store) Status() (Summary, error) {
	var result Summary
	// Explicit inspection may overlap a large inbox commit. It has no host deadline.
	err := s.transactionUntil(true, time.Now().Add(2*time.Second), func(d *state, now time.Time) (bool, error) {
		result = summarize(d, now)
		return false, s.inboxStatus(d, &result)
	})
	if err == nil {
		result.HookLockTimeoutSeen = s.hookTimeoutMarker(false)
	}
	return result, err
}

func firstDue(d *state, now time.Time) int {
	front := map[string]bool{}
	for i, b := range d.Queue {
		if front[b.Signal] {
			continue
		}
		front[b.Signal] = true
		if !b.Due.After(now) && !b.Lease.After(now) {
			return i
		}
	}
	return -1
}

func (s *Store) reserve(d *state, now time.Time) (string, error) {
	if d.WorkerUntil.After(now) || firstDue(d, now) < 0 {
		return "", nil
	}
	token, err := s.id(16)
	if err != nil {
		return "", err
	}
	d.Worker, d.WorkerUntil = token, now.Add(8*time.Second)
	return token, nil
}

func (s *Store) Reserve() (string, error) {
	var token string
	err := s.transaction(false, func(d *state, now time.Time) (bool, error) {
		var err error
		token, err = s.reserve(d, now)
		return token != "", err
	})
	return token, err
}

func (s *Store) Release(token string) {
	_ = s.transaction(false, func(d *state, _ time.Time) (bool, error) {
		if d.Worker != token {
			return false, nil
		}
		d.Worker, d.WorkerUntil = "", time.Time{}
		return true, nil
	})
}

var ErrIncomplete = errors.New("delivery_incomplete")

// Claim a small ordered prefix per signal. Never start another request
// after the first second: even a 3s timeout then fits the 5s claim lease.
const deliveryClaimBatch = 16

func (s *Store) Flush(ctx context.Context, token string) (Summary, error) {
	sender, err := transport.New(s.Endpoint.String(), nil)
	if err != nil {
		return Summary{}, ErrState
	}
	if token == "" {
		if err := s.RecoverInbox(ctx); err != nil {
			return Summary{}, err
		}
		if _, err = s.Status(); err != nil {
			return Summary{}, err
		}
		token, err = s.Reserve()
		if err != nil {
			return Summary{}, err
		}
		if token == "" {
			result, err := s.Status()
			if err == nil && (result.Pending > 0 || result.InboxPending > 0 || result.InboxHeld > 0) {
				err = ErrIncomplete
			}
			return result, err
		}
	}
	released := false
	defer func() {
		if !released {
			s.Release(token)
		}
	}()
	problem := false
	var result Summary
	// A scheduled handoff should not cancel an in-flight POST after the
	// receiver has committed it. Leave room for the transport timeout.
	deadline, bounded := ctx.Deadline()
	canSend := func() bool {
		return ctx.Err() == nil && (!bounded || time.Until(deadline) > transport.RequestTimeout)
	}
	for canSend() {
		if err := s.promote(time.Now().Add(time.Second)); err != nil && err != ErrFull {
			return result, err
		}
		var items []batch
		// The sender runs outside the host hook. Give it a longer window
		// than a foreground writer, including when saving accepted POSTs.
		err = s.transactionUntil(false, time.Now().Add(time.Second), func(d *state, now time.Time) (bool, error) {
			if d.Worker != token {
				return false, ErrGeneration
			}
			blocked := map[string]bool{}
			for i := 0; i < len(d.Queue) && len(items) < deliveryClaimBatch; {
				q := &d.Queue[i]
				if blocked[q.Signal] || q.Due.After(now) || q.Lease.After(now) {
					blocked[q.Signal] = true
					i++
					continue
				}
				if q.Attempts >= s.cfg.Limits.MaxAttempts {
					d.Queue = append(d.Queue[:i], d.Queue[i+1:]...)
					d.Counters["dropped"]++
					d.Counters["exhausted"]++
					d.Last = "exhausted"
					problem = true
					continue
				}
				if q.Claim != "" {
					d.Counters["recovered_claim"]++
				}
				q.Attempts++
				q.Claim, q.Lease = token, now.Add(5*time.Second)
				items = append(items, *q)
				i++
			}
			if len(items) == 0 {
				d.Worker, d.WorkerUntil = "", time.Time{}
				result = summarize(d, now)
				return true, s.inboxStatus(d, &result)
			}
			d.WorkerUntil = now.Add(8 * time.Second)
			return true, nil
		})
		if err != nil {
			return result, err
		}
		if len(items) == 0 {
			if result.Counters == nil {
				continue
			}
			released = true
			if result.Pending > 0 || result.InboxPending > 0 || result.InboxHeld > 0 || problem {
				return result, ErrIncomplete
			}
			return result, nil
		}
		completed := make(map[string]transport.Result, len(items))
		blocked := map[string]bool{}
		generationChanged := false
		for _, item := range items {
			if blocked[item.Signal] {
				continue
			}
			if !canSend() || !s.now().Before(item.Lease.Add(-4*time.Second)) {
				break
			}
			if !s.CurrentGeneration() {
				generationChanged = true
				break
			}
			send, _ := sender.Post(ctx, item.Signal, item.Payload)
			completed[item.ID] = send
			if send.Retryable {
				blocked[item.Signal] = true
			}
		}
		err = s.transactionUntil(false, time.Now().Add(time.Second), func(d *state, now time.Time) (bool, error) {
			if d.Worker != token {
				return false, ErrGeneration
			}
			for _, item := range items {
				pos := -1
				for i, q := range d.Queue {
					if q.ID == item.ID && q.Claim == token {
						pos = i
						break
					}
				}
				if pos < 0 {
					continue
				}
				q := d.Queue[pos]
				send, sent := completed[q.ID]
				if !sent {
					// Cancellation and an earlier retryable failure must not
					// strand an unsent item or consume its retry budget.
					d.Queue[pos].Attempts--
					d.Queue[pos].Lease, d.Queue[pos].Claim = time.Time{}, ""
					continue
				}
				d.Last = send.Class
				switch send.Class {
				case "accepted":
					d.Counters["delivered"]++
				case "warning":
					d.Counters["delivered"]++
					d.Counters["receiver_warning"]++
				case "partial":
					d.Counters["partial"]++
					d.Counters["receiver_rejected"] += send.Rejected
					problem = true
				default:
					problem = true
					if send.Class == "malformed_success" || send.Class == "response_too_large" {
						d.Counters["ambiguous"]++
					}
					if send.Retryable && q.Attempts < s.cfg.Limits.MaxAttempts {
						delay := send.RetryAfter
						if delay <= 0 {
							delay = s.backoff(q.Attempts)
						}
						due := now.Add(delay)
						if due.Before(q.Created.Add(time.Duration(s.cfg.Limits.TTLSeconds) * time.Second)) {
							d.Queue[pos].Due, d.Queue[pos].Lease, d.Queue[pos].Claim = due, time.Time{}, ""
							d.Counters["retry"]++
							continue
						}
					}
					d.Counters["dropped"]++
					d.Counters["failed"]++
				}
				d.Queue = append(d.Queue[:pos], d.Queue[pos+1:]...)
			}
			return true, nil
		})
		if err != nil {
			return result, err
		}
		if generationChanged {
			return result, ErrGeneration
		}
	}
	err = s.transaction(false, func(d *state, now time.Time) (bool, error) {
		result = summarize(d, now)
		return false, nil
	})
	if err == nil && (problem || result.Pending > 0) {
		err = ErrIncomplete
	}
	return result, err
}

// CurrentGeneration checks the on-disk configuration and destination before
// a long-lived reader accepts another record or a sender starts a request.
func (s *Store) CurrentGeneration() bool {
	current, err := s.cfg.Reload(s.path)
	if err != nil {
		return false
	}
	endpoint, err := config.Endpoint(os.Getenv(current.Exporter.EndpointEnv))
	if err != nil {
		return false
	}
	generation, err := generationOf(current, endpoint)
	return err == nil && generation == s.generation
}

func (s *Store) backoff(attempt int) time.Duration {
	base := min(60*time.Second, time.Second<<min(6, attempt-1))
	var random [2]byte
	if _, err := s.random.Read(random[:]); err != nil {
		return base
	}
	return min(60*time.Second, base/2+time.Duration(binary.BigEndian.Uint16(random[:]))*base/65536)
}
