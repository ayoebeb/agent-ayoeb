package review

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func finishedReviewFixture(mode domain.ReviewerInterfaceMode, status domain.ReviewRunStatus) (*fakeStore, *probeLauncher, *Engine) {
	handle := "review-mer-1"
	if mode == domain.ReviewerInterfaceChat {
		handle = reviewerChatHandlePrefix + "rev-1"
	}
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, InterfaceMode: mode,
			ReviewerHandleID: handle, ReviewerActivityState: domain.ActivityIdle},
		runs: []domain.ReviewRun{{ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: status}},
	}
	launcher := &probeLauncher{fakeLauncher: fakeLauncher{alive: true, handle: handle, interfaceMode: mode}}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	return store, launcher, newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
}

func stopFinishedTwice(t *testing.T, eng *Engine) {
	t.Helper()
	for range 2 {
		if err := eng.StopFinishedReviewers(context.Background()); err != nil {
			t.Fatalf("StopFinishedReviewers: %v", err)
		}
	}
}

func TestStopFinishedReviewersStopsACompletedReviewOnTheSecondLook(t *testing.T) {
	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceTUI, domain.ReviewerInterfaceChat} {
		t.Run(string(mode), func(t *testing.T) {
			store, launcher, eng := finishedReviewFixture(mode, domain.ReviewRunComplete)
			handle := store.review.ReviewerHandleID
			if err := eng.StopFinishedReviewers(context.Background()); err != nil {
				t.Fatalf("StopFinishedReviewers: %v", err)
			}
			if launcher.destroyed {
				t.Fatal("the reviewer was stopped before it could end its turn")
			}
			if err := eng.StopFinishedReviewers(context.Background()); err != nil {
				t.Fatalf("StopFinishedReviewers: %v", err)
			}
			if launcher.destroyedHandle != handle || store.review.ReviewerHandleID != "" {
				t.Fatalf("destroyed %q, stored handle %q", launcher.destroyedHandle, store.review.ReviewerHandleID)
			}
			live, err := store.ListLiveReviewerHandles(context.Background())
			if err != nil || len(live) != 0 {
				t.Fatalf("live reviewer handles = %+v, err=%v", live, err)
			}
		})
	}
}

func TestStopFinishedReviewersKeepsAReviewerThatTookAMessageMeanwhile(t *testing.T) {
	store, launcher, eng := finishedReviewFixture(domain.ReviewerInterfaceChat, domain.ReviewRunComplete)
	launcher.refuseIdleStop = true
	stopFinishedTwice(t, eng)
	if launcher.destroyed || store.review.ReviewerHandleID == "" {
		t.Fatalf("refused idle stop still cleared the reviewer: %+v", store.review)
	}
}

// The open chat can belong to a one-off reviewer, not the preferred one.
func TestRestoreReviewerRestoresTheOpenReviewNotThePreferredOne(t *testing.T) {
	store, launcher, eng := finishedReviewFixture(domain.ReviewerInterfaceTUI, domain.ReviewRunComplete)
	store.review.Harness, store.runs[0].Harness = domain.ReviewerClaudeCode, domain.ReviewerClaudeCode
	store.review.ReviewerHandleID = ""
	launcher.alive = false
	if _, err := eng.RestoreReviewer(context.Background(), "mer-1", "rev-1"); err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if !launcher.restored || launcher.gotSpec.Harness != domain.ReviewerClaudeCode || launcher.gotSpec.ReviewSessionID != "rev-1" {
		t.Fatalf("restore spec = %+v", launcher.gotSpec)
	}
	if _, err := eng.RestoreReviewer(context.Background(), "mer-1", "someone-elses"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown review: err=%v", err)
	}
}

func TestTriggerWithNothingToReviewKeepsAResumedReviewer(t *testing.T) {
	store, launcher, eng := finishedReviewFixture(domain.ReviewerInterfaceTUI, domain.ReviewRunComplete)
	store.runs[0].Verdict = domain.VerdictApproved
	if _, err := eng.RestoreReviewer(context.Background(), "mer-1"); err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	res, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{})
	if err != nil || res.Created {
		t.Fatalf("trigger on a reviewed head: created=%v err=%v", res.Created, err)
	}
	stopFinishedTwice(t, eng)
	if launcher.destroyed {
		t.Fatal("a trigger that started no pass dropped the Resume")
	}
}

func TestStopFinishedReviewersKeepsWorkingReviewers(t *testing.T) {
	cases := map[string]struct {
		mode   domain.ReviewerInterfaceMode
		status domain.ReviewRunStatus
		setup  func(*fakeStore, *probeLauncher)
	}{
		"running pass": {mode: domain.ReviewerInterfaceTUI, status: domain.ReviewRunRunning},
		"paused pass":  {mode: domain.ReviewerInterfaceChat, status: domain.ReviewRunPaused},
		"chat turn in progress": {mode: domain.ReviewerInterfaceChat, status: domain.ReviewRunComplete,
			setup: func(_ *fakeStore, l *probeLauncher) { l.busy = true }},
		"terminal turn in progress": {mode: domain.ReviewerInterfaceTUI, status: domain.ReviewRunComplete,
			setup: func(s *fakeStore, _ *probeLauncher) {
				s.review.ReviewerActivityState = domain.ActivityActive
				s.review.UpdatedAt = time.Unix(-1, 0).UTC()
			}},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			store, launcher, eng := finishedReviewFixture(tc.mode, tc.status)
			if tc.setup != nil {
				tc.setup(store, launcher)
			}
			stopFinishedTwice(t, eng)
			if launcher.destroyed || store.review.ReviewerHandleID == "" {
				t.Fatalf("a working reviewer was stopped: %q", launcher.destroyedHandle)
			}
		})
	}
}

func TestStopFinishedReviewersStopsATerminalReviewerThatWentQuietWhileActive(t *testing.T) {
	store, launcher, eng := finishedReviewFixture(domain.ReviewerInterfaceTUI, domain.ReviewRunComplete)
	store.review.ReviewerActivityState = domain.ActivityActive
	store.review.UpdatedAt = time.Unix(0, 0).Add(-reviewerTurnGrace).UTC()
	stopFinishedTwice(t, eng)
	if !launcher.destroyed || store.review.ReviewerHandleID != "" || store.review.ReviewerActivityState != domain.ActivityIdle {
		t.Fatalf("quiet reviewer: destroyed=%v review=%+v", launcher.destroyed, store.review)
	}
}

func TestStopFinishedReviewersKeepsAReviewerAPersonAskedBack(t *testing.T) {
	_, launcher, eng := finishedReviewFixture(domain.ReviewerInterfaceTUI, domain.ReviewRunComplete)
	if _, err := eng.RestoreReviewer(context.Background(), "mer-1"); err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	stopFinishedTwice(t, eng)
	if launcher.destroyed {
		t.Fatal("a reviewer a person asked back was stopped")
	}
}

func TestRestoreUnfinishedReviewerRestoresOnlyAnUnfinishedPass(t *testing.T) {
	for status, want := range map[domain.ReviewRunStatus]bool{
		domain.ReviewRunComplete: false,
		domain.ReviewRunFailed:   false,
		domain.ReviewRunRunning:  true,
		domain.ReviewRunPaused:   true,
	} {
		t.Run(string(status), func(t *testing.T) {
			store, launcher, eng := finishedReviewFixture(domain.ReviewerInterfaceTUI, status)
			store.review.ReviewerHandleID = ""
			launcher.alive = false
			if _, err := eng.RestoreUnfinishedReviewer(context.Background(), "mer-1"); err != nil {
				t.Fatalf("RestoreUnfinishedReviewer: %v", err)
			}
			if launcher.restored != want {
				t.Fatalf("restored = %v, want %v", launcher.restored, want)
			}
		})
	}
}

// A daemon start recovers reviewer chats through the real query, which must
// leave a finished review alone and still bring back a running one.
func TestRecoverChatReviewersSkipsFinishedReviews(t *testing.T) {
	for status, want := range map[domain.ReviewRunStatus]bool{
		domain.ReviewRunComplete: false,
		domain.ReviewRunRunning:  true,
	} {
		t.Run(string(status), func(t *testing.T) {
			ctx := context.Background()
			store := newSQLiteReviewStore(t)
			now := time.Now().UTC().Truncate(time.Second)
			worker := liveWorker()
			worker.ID, worker.CreatedAt, worker.UpdatedAt = "", now, now
			seedReviewWorker(t, store, worker)
			sessions, err := store.ListAllSessions(ctx)
			if err != nil || len(sessions) != 1 {
				t.Fatalf("sessions = %+v, err=%v", sessions, err)
			}
			worker = sessions[0]
			review := domain.Review{ID: "rev-1", SessionID: worker.ID, ProjectID: worker.ProjectID, Harness: domain.ReviewerCodex,
				InterfaceMode: domain.ReviewerInterfaceChat, ProviderConversationID: "provider-1", CreatedAt: now, UpdatedAt: now}
			if err := store.UpsertReview(ctx, review); err != nil {
				t.Fatalf("upsert review: %v", err)
			}
			if err := store.InsertReviewRun(ctx, domain.ReviewRun{ID: "run-1", ReviewID: review.ID, SessionID: worker.ID,
				Harness: review.Harness, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: status, CreatedAt: now}); err != nil {
				t.Fatalf("insert run: %v", err)
			}
			launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, handle: reviewerChatHandlePrefix + review.ID}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
			if err := eng.RecoverChatReviewers(ctx); err != nil {
				t.Fatalf("RecoverChatReviewers: %v", err)
			}
			if launcher.restored != want {
				t.Fatalf("restored = %v, want %v", launcher.restored, want)
			}
		})
	}
}
