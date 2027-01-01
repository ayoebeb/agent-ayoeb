package usage

import (
	"testing"
	"time"
)

func TestMissingArtifactRetryDelayGrowsToADay(t *testing.T) {
	want := []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute, 5 * time.Minute, 15 * time.Minute, time.Hour, 6 * time.Hour, 24 * time.Hour}
	for i, w := range want {
		if got := missingArtifactRetryDelay(int64(i + 1)); got != w {
			t.Errorf("failure %d: delay = %v, want %v", i+1, got, w)
		}
	}
	if got := missingArtifactRetryDelay(4178); got != 24*time.Hour {
		t.Errorf("long-missing source waits %v, want a day", got)
	}
}

// A source whose file never comes back used to be tried every 5 minutes for ever.
func TestMissingArtifactRetryCountOverAWeek(t *testing.T) {
	attempts := func(delay func(int64) time.Duration) int {
		var elapsed time.Duration
		n := 0
		for failures := int64(1); ; failures++ {
			elapsed += delay(failures)
			if elapsed > 7*24*time.Hour {
				return n
			}
			n++
		}
	}
	before, after := attempts(retryDelay), attempts(missingArtifactRetryDelay)
	t.Logf("attempts in a week: before %d, after %d", before, after)
	if after > 20 || before < 1500 {
		t.Fatalf("attempts in a week: before %d, after %d", before, after)
	}
}
