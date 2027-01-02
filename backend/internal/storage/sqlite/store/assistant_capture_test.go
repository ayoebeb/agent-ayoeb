package store_test

import (
	"context"
	"testing"
	"time"
)

func TestAssistantCaptureIsDeliveredOnceAndAnUndeliveredOneIsHandedOutAgain(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Date(2027, 1, 5, 10, 0, 0, 0, time.UTC)

	delivered, err := s.ClaimAssistantCapture(ctx, "cap-00000001", "phone", now)
	if err != nil || delivered {
		t.Fatalf("first claim = %v, %v; want not delivered", delivered, err)
	}
	// The send failed: claiming again (the retry) must still be allowed through.
	if delivered, err = s.ClaimAssistantCapture(ctx, "cap-00000001", "phone", now); err != nil || delivered {
		t.Fatalf("claim before delivery = %v, %v; want not delivered", delivered, err)
	}
	if err := s.MarkAssistantCaptureDelivered(ctx, "cap-00000001", now); err != nil {
		t.Fatal(err)
	}
	if delivered, err = s.ClaimAssistantCapture(ctx, "cap-00000001", "phone", now); err != nil || !delivered {
		t.Fatalf("claim after delivery = %v, %v; want delivered", delivered, err)
	}
	// Another capture is its own thing.
	if delivered, err = s.ClaimAssistantCapture(ctx, "cap-00000002", "desktop", now); err != nil || delivered {
		t.Fatalf("other capture = %v, %v", delivered, err)
	}
}

func TestAssistantCaptureIdsAreForgottenAfterAMonth(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	old := time.Date(2027, 1, 5, 10, 0, 0, 0, time.UTC)
	if _, err := s.ClaimAssistantCapture(ctx, "cap-00000001", "phone", old); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkAssistantCaptureDelivered(ctx, "cap-00000001", old); err != nil {
		t.Fatal(err)
	}
	// A claim 31 days later prunes it: the same id is a new capture again.
	later := old.AddDate(0, 0, 31)
	if _, err := s.ClaimAssistantCapture(ctx, "cap-00000002", "phone", later); err != nil {
		t.Fatal(err)
	}
	if delivered, err := s.ClaimAssistantCapture(ctx, "cap-00000001", "phone", later); err != nil || delivered {
		t.Fatalf("old id = %v, %v; want forgotten", delivered, err)
	}
}
