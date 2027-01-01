package webpush

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestFailedSendsSayWhetherTryingAgainCanHelp(t *testing.T) {
	cases := []struct {
		status    int
		header    string
		wantRetry bool
		wantAfter time.Duration
	}{
		{http.StatusServiceUnavailable, "", true, 0},
		{http.StatusInternalServerError, "", true, 0},
		{http.StatusTooManyRequests, "120", true, 2 * time.Minute},
		{http.StatusRequestTimeout, "", true, 0},
		{http.StatusBadRequest, "", false, 0},
		{http.StatusUnauthorized, "", false, 0},
		{http.StatusForbidden, "", false, 0},
		{http.StatusRequestEntityTooLarge, "", false, 0},
	}
	for _, tc := range cases {
		fake := newFakePush(t, tc.status)
		fake.retryAfter = tc.header
		svc := openService(t)
		sub, _ := svc.Subscribe(newPhone(t).input(fake.URL + "/x"))
		out, err := svc.Deliver(context.Background(), sub, Notice{Title: "t"})
		if out != Failed || err == nil {
			t.Fatalf("%d: outcome %v err %v", tc.status, out, err)
		}
		after, retry := RetryPlan(err)
		if retry != tc.wantRetry || after != tc.wantAfter {
			t.Errorf("%d: retry %v after %v, want %v after %v", tc.status, retry, after, tc.wantRetry, tc.wantAfter)
		}
	}
}

func TestAnUnreachablePushServiceIsWorthTryingAgain(t *testing.T) {
	fake := newFakePush(t, http.StatusCreated)
	svc := openService(t)
	sub, _ := svc.Subscribe(newPhone(t).input(fake.URL + "/x"))
	fake.Close()
	_, err := svc.Deliver(context.Background(), sub, Notice{Title: "t"})
	if _, retry := RetryPlan(err); !retry {
		t.Fatalf("%v is not retried", err)
	}
}

func TestErrorsThatAreNotTheServicesAnswerAreNeverRetried(t *testing.T) {
	for _, err := range []error{nil, errors.New("webpush: bad subscription key"), ErrPayloadTooLarge, ErrEndpointNotAllowed} {
		if _, retry := RetryPlan(err); retry {
			t.Errorf("%v would be retried", err)
		}
	}
}

func TestRetryAfterIsSecondsOrADate(t *testing.T) {
	now := time.Date(2027, 1, 13, 12, 0, 0, 0, time.UTC)
	cases := map[string]time.Duration{
		"":                                 0,
		"30":                               30 * time.Second,
		" 30 ":                             30 * time.Second,
		"-5":                               0,
		"soon":                             0,
		"Wed, 13 Jan 2027 12:05:00 GMT":    5 * time.Minute,
		"Wed, 13 Jan 2027 11:00:00 GMT":    0, // a date in the past
		"Thu, 14 Jan 2027 12:00:00 +0000x": 0, // not a date
	}
	for value, want := range cases {
		if got := parseRetryAfter(value, now); got != want {
			t.Errorf("%q: %v, want %v", value, got, want)
		}
	}
}

func TestSettledTimeIsKeptAcrossRestartsAndResubscribing(t *testing.T) {
	path := t.TempDir() + "/mobile/subs.json"
	store, err := OpenStore(path, nil)
	if err != nil {
		t.Fatal(err)
	}
	in := newPhone(t).input("https://web.push.apple.com/abc")
	sub, err := store.Upsert(in)
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2027, 1, 13, 12, 0, 0, 0, time.UTC)
	if err := store.MarkSettled(sub.ID, at); err != nil {
		t.Fatal(err)
	}
	// Only forward: an older time changes nothing.
	if err := store.MarkSettled(sub.ID, at.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	// The app announcing the phone again (every app start) keeps it.
	if _, err := store.Upsert(in); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenStore(path, nil)
	if err != nil {
		t.Fatal(err)
	}
	subs := reopened.List()
	if len(subs) != 1 || !subs[0].SettledAt.Equal(at) {
		t.Fatalf("after reopening: %+v", subs)
	}
	// An unknown id is not an error and creates nothing.
	if err := reopened.MarkSettled("nobody", at); err != nil || len(reopened.List()) != 1 {
		t.Fatalf("unknown id: %v", err)
	}
}
