package assistant

import (
	"context"
	"testing"
)

func TestAdmitCountsBackgroundRunsWithTheirOwnLimitInsideTheDailyCap(t *testing.T) {
	ctx := context.Background()
	fx := newFixture(t)
	if ok, err := fx.svc.Admit(ctx, 4); ok || err != nil {
		t.Fatalf("the assistant is off: no run, got %v %v", ok, err)
	}
	fx.enable(t)
	for i := 0; i < 4; i++ {
		if ok, err := fx.svc.Admit(ctx, 4); !ok || err != nil {
			t.Fatalf("run %d should be allowed: %v %v", i+1, ok, err)
		}
	}
	if ok, _ := fx.svc.Admit(ctx, 4); ok {
		t.Fatal("a fifth run of the same kind in a day is refused")
	}
	if fx.store.runs[fx.svc.localDay()][ReasonMailUnderstand] != 4 {
		t.Fatalf("runs are counted against the daily cap: %v", fx.store.runs)
	}
	fx.now = fx.now.AddDate(0, 0, 1)
	if ok, _ := fx.svc.Admit(ctx, 4); !ok {
		t.Fatal("the next day starts fresh")
	}
}

func TestAdmitStopsNearThePlanLimitAndAtTheDailyCap(t *testing.T) {
	ctx := context.Background()
	fx := newFixture(t)
	fx.enable(t)
	fx.limits.near = true
	if ok, _ := fx.svc.Admit(ctx, 4); ok {
		t.Fatal("near the plan limit nothing runs")
	}
	fx.limits.near = false
	st, _ := fx.store.GetAssistantSettings(ctx)
	fx.store.runs[fx.svc.localDay()] = map[string]int{"schedule": st.DailyRunCap}
	if ok, _ := fx.svc.Admit(ctx, 4); ok {
		t.Fatal("at the daily cap nothing runs")
	}
}
