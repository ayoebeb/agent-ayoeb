package codexappserver

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestCodexResumeUnarchivesFirstWhenAsked(t *testing.T) {
	for _, tt := range []struct {
		name      string
		unarchive bool
		refused   bool
		want      []string
	}{
		{"archived thread", true, false, []string{"thread/unarchive", "thread/resume"}},
		{"thread that was not archived", true, true, []string{"thread/unarchive", "thread/resume"}},
		{"not asked", false, false, []string{"thread/resume"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.respondTo("thread/unarchive", `{"thread":{"id":"thread-1"}}`)
			srv.respondTo("thread/resume", `{"thread":{"id":"thread-1"},"model":"gpt-test"}`)
			if tt.refused {
				srv.replyError("thread/unarchive", -32600, "no archived rollout found for thread id thread-1")
			}
			conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
				SessionID: "archive-codex", ProviderConversationID: "thread-1", WorkspacePath: t.TempDir(),
				Unarchive: tt.unarchive,
			})
			if err != nil {
				t.Fatalf("resume: %v", err)
			}
			defer func() { _ = conv.Close() }()
			srv.mu.Lock()
			var got []string
			for _, f := range srv.seen {
				if f.Method == "thread/unarchive" || f.Method == "thread/resume" {
					got = append(got, f.Method)
				}
			}
			srv.mu.Unlock()
			if !slices.Equal(got, tt.want) {
				t.Fatalf("requests = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestCodexArchiveConversationArchivesItsOwnThread(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.respondTo("thread/archive", `{}`)
	srv.respondTo("thread/resume", `{"thread":{"id":"thread-7"},"model":"gpt-test"}`)
	conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "archive-codex", ProviderConversationID: "thread-7", WorkspacePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("resume: %v", err)
	}
	defer func() { _ = conv.Close() }()
	archiver, ok := conv.(ports.ChatConversationArchiver)
	if !ok {
		t.Fatal("a Codex conversation must be archivable")
	}
	if err := archiver.ArchiveConversation(context.Background()); err != nil {
		t.Fatalf("archive: %v", err)
	}
	sent := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/archive" })
	var params struct {
		ThreadID string `json:"threadId"`
	}
	if err := json.Unmarshal(sent.Params, &params); err != nil || params.ThreadID != "thread-7" {
		t.Fatalf("thread/archive params = %s (%v), want thread-7", sent.Params, err)
	}
}
