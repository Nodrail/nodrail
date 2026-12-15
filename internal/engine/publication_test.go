package engine

import (
	"crypto/rand"
	"os"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"nodrail.local/observe/internal/model"
)

// Exercise parallel opens of the same publisher lock while a consumer
// changes directory entries. A failed open would silently lose a hook.
func TestParallelPublication(t *testing.T) {
	if os.Getenv("NODRAIL_COMPLEXITY") != "1" {
		t.Skip("set NODRAIL_COMPLEXITY=1 for filesystem stress")
	}
	s, _ := testStore(t)
	s.random = rand.Reader
	dir, err := s.openDir()
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(dir)
	const writers, perWriter = 32, 80
	o := model.Observation{Op: "session.start", Adapter: "claude-code", Run: "s", At: time.Now(), Observed: time.Now()}
	var wg sync.WaitGroup
	for range writers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range perWriter {
				if err := s.publishHook(dir, o); err != nil {
					t.Error(err)
					return
				}
			}
		}()
	}
	defer wg.Wait()
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	seen := make(map[string]bool)
	for {
		finished := false
		select {
		case <-done:
			finished = true
		default:
		}
		names, err := inboxNames(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, n := range names {
			if seen[n] {
				t.Fatal("duplicate publication")
			}
			seen[n] = true
			if err := unix.Unlinkat(dir, n, 0); err != nil {
				t.Fatal(err)
			}
		}
		if finished {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if len(seen) != writers*perWriter {
		t.Fatalf("observed %d unique entries, want %d", len(seen), writers*perWriter)
	}
}
