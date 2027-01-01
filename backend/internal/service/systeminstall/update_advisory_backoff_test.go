package systeminstall

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestLookupRetryDueBacksOffAfterRepeatedProbeFailures(t *testing.T) {
	now := time.Now().UTC()
	probe := func(failures int, age time.Duration) UpdateAdvisory {
		return UpdateAdvisory{Status: UpdateStatusUnknown, Reason: UpdateReasonOwnershipUnconfirmed, probeFailed: true, probeFailures: failures, CheckedAt: now.Add(-age)}
	}
	for _, tt := range []struct {
		name   string
		cached UpdateAdvisory
		due    bool
	}{
		{"first failure, 29 min", probe(1, 29*time.Minute), false},
		{"first failure, 31 min", probe(1, 31*time.Minute), true},
		{"second failure, 1 h", probe(2, time.Hour), false},
		{"second failure, 2 h 1 min", probe(2, 2*time.Hour+time.Minute), true},
		{"third failure, 5 h", probe(3, 5*time.Hour), false},
		{"third failure, 6 h 1 min", probe(3, 6*time.Hour+time.Minute), true},
		{"fourth failure, 23 h", probe(4, 23*time.Hour), false},
		{"fourth failure, 24 h 1 min", probe(4, 24*time.Hour+time.Minute), true},
		{"tenth failure, 23 h: the last step repeats", probe(10, 23*time.Hour), false},
		{"a failed release lookup keeps 30 min", UpdateAdvisory{Status: UpdateStatusUnknown, Reason: UpdateReasonLookupFailed, probeFailures: 5, CheckedAt: now.Add(-31 * time.Minute)}, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := lookupRetryDue(tt.cached, now); got != tt.due {
				t.Fatalf("lookupRetryDue = %v, want %v", got, tt.due)
			}
		})
	}
}

// A CLI whose version probe never works was started every 30 minutes for ever.
// A week of reads, one every 30 minutes, with the clock moved by ageing the
// cached result.
func TestUpdateAdvisoryStartsABrokenCLIFewerTimesOverAWeek(t *testing.T) {
	s := newTestService("darwin")
	var probes atomic.Int32
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		probes.Add(1)
		return VerifyResult{ResolvedPath: "/opt/bin/codex"}, errors.New("version probe timed out")
	})
	s.officialVersion = func(context.Context, Target) (string, error) { return "1.0.0", nil }

	const step = 30 * time.Minute
	steps := int(7 * 24 * time.Hour / step)
	for range steps + 1 {
		if _, err := s.UpdateAdvisory(context.Background(), TargetCodex, false); err != nil {
			t.Fatal(err)
		}
		s.mu.Lock()
		cached := s.updateAdvisories[TargetCodex]
		cached.CheckedAt = cached.CheckedAt.Add(-step)
		s.updateAdvisories[TargetCodex] = cached
		s.mu.Unlock()
	}
	// Reads at 0, 0.5, 2.5, 8.5, 32.5, 56.5, ... h. With the flat 30 minute wait it was one probe per read.
	before := steps + 1
	if got := int(probes.Load()); got != 10 {
		t.Fatalf("probes in a week = %d, want 10 (was %d)", got, before)
	}
	t.Logf("probes in 7 days: before %d, after %d", before, probes.Load())
}

func TestUpdateAdvisoryProbeFailureCountStartsAgainAfterASuccess(t *testing.T) {
	s := newTestService("darwin")
	var fail atomic.Bool
	fail.Store(true)
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		if fail.Load() {
			return VerifyResult{ResolvedPath: "/opt/bin/codex"}, errors.New("version probe timed out")
		}
		return VerifyResult{ResolvedPath: "/opt/bin/codex", Output: "1.0.0"}, nil
	})
	s.officialVersion = func(context.Context, Target) (string, error) { return "1.0.0", nil }
	age := func(d time.Duration) {
		s.mu.Lock()
		cached := s.updateAdvisories[TargetCodex]
		cached.CheckedAt = cached.CheckedAt.Add(-d)
		s.updateAdvisories[TargetCodex] = cached
		s.mu.Unlock()
	}
	read := func(refresh bool) UpdateAdvisory {
		advisory, err := s.UpdateAdvisory(context.Background(), TargetCodex, refresh)
		if err != nil {
			t.Fatal(err)
		}
		return advisory
	}
	read(false)
	age(time.Hour)
	if got := read(false); got.probeFailures != 2 {
		t.Fatalf("probe failures after two failed reads = %d, want 2", got.probeFailures)
	}
	fail.Store(false)
	if got := read(true); got.probeFailed || got.probeFailures != 0 {
		t.Fatalf("after a working probe: probeFailed=%v failures=%d, want a clean result", got.probeFailed, got.probeFailures)
	}
	fail.Store(true)
	age(0)
	if got := read(true); got.probeFailures != 1 {
		t.Fatalf("first failure after a success counted %d, want 1", got.probeFailures)
	}
}
