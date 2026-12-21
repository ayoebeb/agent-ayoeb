package telemetry

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// DenylistSink drops named event streams before they reach the sink it wraps.
//
// This is the telemetry kill switch. Every other control in this package is
// compiled into the build: to silence a stream we had to ship a release and
// wait for users to install it, which took weeks the last time a stream turned
// out to be expensive. A configured denylist can silence one immediately on the
// installs that already exist, because the supervisor passes it through on
// daemon startup.
//
// Wrap only the remote (billed) sink. Local SQLite storage should keep every
// event so a stream silenced in production is still debuggable locally.
type DenylistSink struct {
	next     ports.EventSink
	denied   map[string]struct{}
	prefixes []string
}

// NewDenylistSink wraps next, dropping any event whose name matches an entry in
// names. An entry ending in "*" matches by prefix, so "ao.renderer.*" silences a
// whole family without enumerating it. Matching is case-insensitive because
// these values are typed by a human under time pressure.
//
// Returns next unchanged when names is empty, so the common case adds no
// indirection.
func NewDenylistSink(next ports.EventSink, names []string) ports.EventSink {
	if next == nil || len(names) == 0 {
		return next
	}
	s := &DenylistSink{next: next, denied: make(map[string]struct{}, len(names))}
	for _, raw := range names {
		name := strings.ToLower(strings.TrimSpace(raw))
		if name == "" {
			continue
		}
		if strings.HasSuffix(name, "*") {
			if prefix := strings.TrimSuffix(name, "*"); prefix != "" {
				s.prefixes = append(s.prefixes, prefix)
			}
			continue
		}
		s.denied[name] = struct{}{}
	}
	if len(s.denied) == 0 && len(s.prefixes) == 0 {
		return next
	}
	return s
}

// Emit forwards the event unless its name is denied.
func (s *DenylistSink) Emit(ctx context.Context, ev ports.TelemetryEvent) {
	if s.blocks(ev.Name) {
		return
	}
	s.next.Emit(ctx, ev)
}

// Close delegates: this sink owns no resources of its own, but it must not
// swallow the wrapped sink's shutdown, which is what flushes pending exports.
func (s *DenylistSink) Close(ctx context.Context) error {
	return s.next.Close(ctx)
}

// EventDenied reports whether names (the kill-switch list) silences event,
// with the same matching DenylistSink applies.
func EventDenied(names []string, event string) bool {
	s, ok := NewDenylistSink(NoopSink{}, names).(*DenylistSink)
	return ok && s.blocks(event)
}

// blocks reports whether an event name is silenced. The current name and every
// name it was exported under before the rename are checked, so a kill-switch
// entry written as "ao.v2.app.active" or "ao.session.*" keeps working.
func (s *DenylistSink) blocks(name string) bool {
	for _, candidate := range append([]string{name}, legacyEventNames[name]...) {
		lowered := strings.ToLower(strings.TrimSpace(candidate))
		if lowered == "" {
			continue
		}
		if _, ok := s.denied[lowered]; ok {
			return true
		}
		for _, prefix := range s.prefixes {
			if strings.HasPrefix(lowered, prefix) {
				return true
			}
		}
	}
	return false
}

// legacyEventNames lists the names an event was exported under before the
// {product}.{object}.{past_tense_verb} rename. Export uses the current name only;
// these exist so a kill-switch entry written against an old name
// (AO_TELEMETRY_DISABLED_EVENTS) still silences the renamed stream.
var legacyEventNames = map[string][]string{
	"ao.sessions.spawned":            {"ao.session.spawned"},
	"ao.sessions.spawn_failed":       {"ao.session.spawn_failed"},
	"ao.sessions.input_wait_started": {"ao.session.waiting_input_entered"},
	"ao.sessions.input_wait_ended":   {"ao.session.waiting_input_exited"},
	"ao.sessions.first_spawned":      {"ao.onboarding.first_session_spawned"},
	"ao.projects.first_added":        {"ao.onboarding.first_project_added"},
	"ao.reviews.triggered":           {"ao.review.triggered"},
	"ao.reviews.submitted":           {"ao.review.submitted"},
	"ao.reviews.trigger_failed":      {"ao.review.trigger_failed"},
	"ao.reviews.cancelled":           {"ao.review.cancelled"},
	"ao.usage.cli_usage_errors":      {"ao.cli.usage_errors"},
	"ao.harnesses.updated":           {"ao.harness.update"},
	"ao.harnesses.version_switched":  {"ao.harness.version_switch"},
	// ao.app.active is the desktop heartbeat's current name, so it does not
	// silence the CLI one; the shared pre-rename ao.v2.app.active does.
	"ao.cli.active":  {"ao.v2.app.active"},
	"ao.cli.invoked": {"ao.v2.cli.invoked"},
}
