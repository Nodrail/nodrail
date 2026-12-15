package engine

import (
	"fmt"
	"testing"
	"time"

	"nodrail.local/observe/internal/model"
)

// Advance the store's clock through 30 days of sparse traffic during a
// complete outage. The default 24h TTL spans four six-hour intervals.
func TestDeliveryMonthOfExpiry(t *testing.T) {
	s, now := testStore(t)
	for i := range 120 {
		o := model.Observation{Adapter: "script", Run: fmt.Sprintf("work-%d", i), Attempt: "one", ID: "start", Op: "attempt.start", Stage: "build", At: *now, Observed: *now}
		if a, err := s.Admit(o); err != nil || a.Status != "accepted" {
			t.Fatal(a, err)
		}
		if i%4 != 0 {
			o.ID, o.Op = "end", "attempt.end"
			o.At = now.Add(time.Minute)
			if a, err := s.Admit(o); err != nil || a.Status != "accepted" {
				t.Fatal(a, err)
			}
		}
		if err := s.transaction(false, func(d *state, _ time.Time) (bool, error) {
			if len(d.Intervals) > 4 || len(d.Seen) > 7 || len(d.Queue) > 14 {
				t.Fatalf("unbounded growth after tick %d: intervals=%d IDs=%d queue=%d", i, len(d.Intervals), len(d.Seen), len(d.Queue))
			}
			return false, nil
		}); err != nil {
			t.Fatal(err)
		}
		*now = now.Add(6 * time.Hour)
	}
	*now = now.Add(48 * time.Hour)
	st, err := s.Status()
	// Expiry is lazy. The final missing end is first detected here and
	// produces its own diagnostic, with a new retention window.
	if err != nil || st.Pending != 1 || st.Counters["expired"] != 419 || st.Counters["stages_incomplete"] != 30 {
		t.Fatalf("final expiry diagnostic: %+v %v", st, err)
	}
	*now = now.Add(25 * time.Hour)
	st, err = s.Status()
	if err != nil || st.Active != 0 || st.Pending != 0 || st.Counters["stages_started"] != 120 || st.Counters["stages_completed"] != 90 || st.Counters["stages_incomplete"] != 30 || st.Counters["expired"] != 420 {
		t.Fatalf("retention accounting: %+v %v", st, err)
	}
	t.Log("120 starts, 90 completed, 30 incomplete, 420 queued requests expired, none remaining")
}
