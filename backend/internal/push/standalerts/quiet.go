// Package standalerts decides when the phone web app is sent a notification
// about the Stand, and sends it through push/webpush. It is calm on purpose:
// one question is one message, several items in a short time are one message,
// nothing is sent in the quiet hours (one summary follows them), nothing is sent
// for an item already answered or open on the phone, and it reacts to events,
// never to a loop that reads the database.
package standalerts

import (
	"strconv"
	"time"
)

// minutes reads "HH:MM" as minutes after midnight; ok is false when it is not a time.
func minutes(clock string) (int, bool) {
	if len(clock) != 5 || clock[2] != ':' {
		return 0, false
	}
	h, errH := strconv.Atoi(clock[:2])
	m, errM := strconv.Atoi(clock[3:])
	if errH != nil || errM != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, false
	}
	return h*60 + m, true
}

// Quiet says whether now falls in the quiet hours from..to (local wall-clock
// times "HH:MM" in loc) and, when it does, the instant they end. The range may
// cross midnight (23:00 to 07:30). Equal times, an empty range or a bad time
// mean no quiet hours.
//
// The test is on the wall clock of loc, so a day that is an hour shorter or
// longer (daylight saving) keeps its quiet hours at the hours the owner named:
// the night a clock goes back lasts an hour longer in real time, the night it
// goes forward an hour less.
func Quiet(now time.Time, loc *time.Location, from, to string) (quiet bool, ends time.Time) {
	f, okF := minutes(from)
	t, okT := minutes(to)
	if !okF || !okT || f == t {
		return false, time.Time{}
	}
	local := now.In(loc)
	at := local.Hour()*60 + local.Minute()
	if f < t {
		quiet = at >= f && at < t
	} else {
		quiet = at >= f || at < t
	}
	if !quiet {
		return false, time.Time{}
	}
	// The next time the wall clock shows `to`: today if it has not passed yet.
	ends = time.Date(local.Year(), local.Month(), local.Day(), t/60, t%60, 0, 0, loc)
	if !ends.After(now) {
		ends = time.Date(local.Year(), local.Month(), local.Day()+1, t/60, t%60, 0, 0, loc)
	}
	return true, ends
}
