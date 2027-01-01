package usage

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A reconcile pass re-discovers and re-registers the transcript of every
// active Claude binding. For a session that is asleep or idle nothing moved
// since the last pass, yet each binding still globbed every project directory
// and the continuation and subagent folders (0.2-0.5 s each, 8-16 s a pass,
// all under the collector lock). The memo remembers what the last complete
// reconcile of a binding saw on disk and skips the binding while that is
// unchanged. Anything that could add usage (a grown, replaced or moved
// transcript, a new continuation or subagent file, a changed session or
// binding state) changes the fingerprint and runs the full reconcile again.
const (
	// reconcileMemoTTL bounds how long a skip can last before a full pass
	// re-verifies the binding, so a change the fingerprint cannot see (for
	// example a copy of the transcript in another project directory) is
	// still found.
	reconcileMemoTTL = 30 * time.Minute
	// reconcileRacyWindow: a directory or file modified this recently may
	// change again inside the filesystem's timestamp granularity without its
	// mtime moving, so such a state is never memoized (same idea as git's
	// racy-timestamp rule).
	reconcileRacyWindow = 2 * time.Second
)

type claudeFingerprint struct {
	workspace    string
	mainPath     string
	mainSize     int64
	mainMod      int64
	mainIdentity string
	projectMod   int64
	baseMod      int64
	baseOK       bool
	subagentsMod int64
	subagentsOK  bool
}

type reconcileMemoEntry struct {
	binding domain.UsageBindingRecord
	session reconcileSessionFacts
	fp      claudeFingerprint
	fullAt  time.Time
	// settled: the fingerprint was taken from files untouched for longer than
	// reconcileRacyWindow, so an equal fingerprint proves nothing changed. An
	// unsettled entry only lets the next reconcile reuse the known path.
	settled bool
}

// reconcileSessionFacts are the session fields that change what a reconcile
// does for a binding.
type reconcileSessionFacts struct {
	terminated bool
	exited     bool
}

type reconcileMemo struct {
	mu      sync.Mutex
	entries map[int64]reconcileMemoEntry
	skipped int64
	ran     int64
	globs   int64 // path discoveries (directory globs) performed
}

func (m *reconcileMemo) get(id int64) (reconcileMemoEntry, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	entry, ok := m.entries[id]
	return entry, ok
}

func (m *reconcileMemo) put(id int64, entry reconcileMemoEntry) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.entries == nil {
		m.entries = make(map[int64]reconcileMemoEntry)
	}
	m.entries[id] = entry
}

func (m *reconcileMemo) forget(id int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.entries, id)
}

// forgetSession drops every binding of one session.
func (m *reconcileMemo) forgetSession(sessionID domain.SessionID) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, entry := range m.entries {
		if entry.binding.SessionID == sessionID {
			delete(m.entries, id)
		}
	}
}

func (m *reconcileMemo) countGlob() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.globs++
}

func (m *reconcileMemo) count(skipped bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if skipped {
		m.skipped++
	} else {
		m.ran++
	}
}

// reconcilePlan is what reconcileBinding decides before doing any discovery.
type reconcilePlan struct {
	skip      bool
	knownPath string
	fp        claudeFingerprint
	memoize   bool
	facts     reconcileSessionFacts
}

// reconcileRun is what one reconcile learned, taken before it registered
// anything so that a file appearing mid-run shows as a difference next time.
type reconcileRun struct {
	path string
	fp   claudeFingerprint
	fpOK bool
}

// memoEligible limits the memo to the case that dominates a pass: an active
// Claude binding of a live (not ended) session with no pending error. Every
// other binding keeps the full reconcile on every pass.
func memoEligible(binding domain.UsageBindingRecord, session domain.SessionRecord) bool {
	return binding.Harness == domain.HarnessClaudeCode &&
		binding.State == domain.UsageBindingActive &&
		binding.LastErrorCode == "" &&
		!session.IsTerminated &&
		session.Activity.State != domain.ActivityExited
}

func (c *Collector) planReconcile(binding domain.UsageBindingRecord, session domain.SessionRecord, now time.Time) reconcilePlan {
	if !memoEligible(binding, session) {
		return reconcilePlan{}
	}
	facts := reconcileSessionFacts{terminated: session.IsTerminated, exited: session.Activity.State == domain.ActivityExited}
	entry, ok := c.reconcileMemo.get(binding.ID)
	plan := reconcilePlan{facts: facts, memoize: true}
	if !ok {
		return plan
	}
	ttl := reconcileMemoTTL + time.Duration(binding.ID%10)*time.Minute
	fresh := now.Sub(entry.fullAt) < ttl && entry.binding.State == binding.State &&
		entry.binding.LastErrorCode == binding.LastErrorCode && entry.session == facts
	fp, statOK := claudeFingerprintOf(entry.fp.mainPath, strings.TrimSpace(session.Metadata.WorkspacePath))
	if !fresh || !statOK {
		return plan
	}
	// The recorded path still names the same file: no glob over every project
	// directory is needed to find it again.
	if fp.mainIdentity == entry.fp.mainIdentity {
		plan.knownPath = entry.fp.mainPath
	}
	if entry.settled && fp == entry.fp {
		plan.skip = true
	}
	return plan
}

// rememberReconcile records the fingerprint of a reconcile that completed
// without error. The fingerprint is taken before the reconcile ran, so a
// change that lands during it is seen as a difference next time.
func (c *Collector) rememberReconcile(
	binding domain.UsageBindingRecord,
	plan reconcilePlan,
	run reconcileRun,
	now time.Time,
	err error,
) {
	path, fp := run.path, run.fp
	if !plan.memoize || err != nil || path == "" || !run.fpOK {
		c.reconcileMemo.forget(binding.ID)
		return
	}
	fullAt := now
	if prior, had := c.reconcileMemo.get(binding.ID); had && plan.knownPath != "" && prior.fp.mainPath == path {
		// A reconcile that reused the known path did not re-verify discovery,
		// so it does not restart the re-verification clock.
		fullAt = prior.fullAt
	}
	c.reconcileMemo.put(binding.ID, reconcileMemoEntry{
		binding: binding, session: plan.facts, fp: fp, fullAt: fullAt, settled: !fingerprintTooFresh(fp, now),
	})
}

func fingerprintTooFresh(fp claudeFingerprint, now time.Time) bool {
	cutoff := now.Add(-reconcileRacyWindow).UnixNano()
	return fp.mainMod > cutoff || fp.projectMod > cutoff ||
		(fp.baseOK && fp.baseMod > cutoff) || (fp.subagentsOK && fp.subagentsMod > cutoff)
}

// claudeFingerprintOf stats the transcript and the two directories whose
// entries a reconcile enumerates. It opens the file once for its identity.
func claudeFingerprintOf(mainPath, workspace string) (claudeFingerprint, bool) {
	if mainPath == "" {
		return claudeFingerprint{}, false
	}
	file, err := os.Open(mainPath)
	if err != nil {
		return claudeFingerprint{}, false
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return claudeFingerprint{}, false
	}
	identity, err := sourceFileID(file)
	if err != nil {
		return claudeFingerprint{}, false
	}
	fp := claudeFingerprint{
		workspace:    workspace,
		mainPath:     mainPath,
		mainSize:     info.Size(),
		mainMod:      info.ModTime().UnixNano(),
		mainIdentity: identity,
	}
	dir, err := os.Stat(filepath.Dir(mainPath))
	if err != nil {
		return claudeFingerprint{}, false
	}
	fp.projectMod = dir.ModTime().UnixNano()
	base := strings.TrimSuffix(mainPath, filepath.Ext(mainPath))
	if info, err := os.Stat(base); err == nil {
		fp.baseOK = true
		fp.baseMod = info.ModTime().UnixNano()
	}
	if sub, err := os.Stat(filepath.Join(base, "subagents")); err == nil {
		fp.subagentsOK = true
		fp.subagentsMod = sub.ModTime().UnixNano()
	}
	return fp, true
}
