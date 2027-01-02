package standalerts

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
)

// reports collects what a candidate's Report said.
type reports struct{ got []bool }

func (r *reports) add(delivered bool) { r.got = append(r.got, delivered) }

func withReport(c Candidate, r *reports) Candidate {
	c.Report = r.add
	return c
}

func TestReportSaysNoWhenNoPhoneIsSetUp(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.subs = nil
	var got reports
	r.engine.Offer(withReport(card("a", "Kies"), &got))
	if len(got.got) != 1 || got.got[0] {
		t.Fatalf("no phone: want one report of false, got %v", got.got)
	}
}

func TestReportSaysYesOnceThePhoneGotIt(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	var got reports
	r.engine.Offer(withReport(card("a", "Kies"), &got))
	if len(got.got) != 0 {
		t.Fatalf("nothing is known before the message goes out: %v", got.got)
	}
	r.clock.advance(DefaultWindow)
	if len(got.got) != 1 || !got.got[0] {
		t.Fatalf("delivered: want one report of true, got %v", got.got)
	}
}

func TestReportSaysNoWhenTheDeliveryFailsForGood(t *testing.T) {
	for name, answer := range map[string]result{
		"refused": {webpush.Failed, &webpush.SendError{Status: 400}},
		"gone":    {webpush.Gone, nil},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
			r.sender.script = []result{answer}
			var got reports
			r.engine.Offer(withReport(card("a", "Kies"), &got))
			r.clock.advance(DefaultWindow + time.Hour)
			if len(got.got) != 1 || got.got[0] {
				t.Fatalf("want one report of false, got %v", got.got)
			}
		})
	}
}

func TestReportWaitsWhileAFailedSendIsRetriedAndThenSaysYes(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.script = []result{down()}
	var got reports
	r.engine.Offer(withReport(card("a", "Kies"), &got))
	r.clock.advance(DefaultWindow)
	if len(got.got) != 0 {
		t.Fatalf("a retry is coming, so nothing is reported yet: %v", got.got)
	}
	r.clock.advance(time.Minute + 5*time.Minute)
	if len(got.got) != 1 || !got.got[0] {
		t.Fatalf("the repeat got through: want true, got %v", got.got)
	}
}
