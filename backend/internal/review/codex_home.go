package review

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	codexHomeEnv       = "CODEX_HOME"
	codexSQLiteHomeEnv = "CODEX_SQLITE_HOME"
)

// codexReviewerShared are the entries of the login's own Codex home that a
// reviewer home links to: the sign-in and the locks guarding its refresh, the
// user's configuration, and the Windows sandbox setup. It is an allowlist on
// purpose. Everything else — threads, state databases, history, the session
// index — must stay private, because the ChatGPT desktop app lists what it
// finds in ~/.codex, and a newer Codex may add another such file.
var codexReviewerShared = []string{
	"auth.json", "auth.json.lock", "auth.lock", ".credentials.json", "mcp-oauth-locks",
	"config.toml", "AGENTS.md", "AGENTS.override.md", "hooks.json", "hooks",
	"skills", "plugins", "prompts", "rules", "vendor_imports",
	"installation_id", "version.json", ".personality_migration",
	".sandbox", ".sandbox-bin", ".sandbox-secrets", ".sandbox_migration", "cap_sid",
}

// isolateCodexReviewer points a Codex reviewer's env at a CODEX_HOME under AO's
// data dir, so its threads are not saved among the user's own Codex chats.
//
// The sign-in is never copied: Codex rotates the refresh token, and a second
// copy would invalidate the user's login. auth.json is a symlink, which Codex
// resolves before it rewrites the file, so there stays one real auth.json.
// When that cannot be set up (no symlink privilege, or a login that is not
// stored in auth.json) the env is left alone and the review runs as it used to.
func (l *agentLauncher) isolateCodexReviewer(spec LaunchSpec, env map[string]string) {
	if spec.Harness != domain.ReviewerCodex || strings.TrimSpace(l.dataDir) == "" {
		return
	}
	base, err := codexLoginHome(env)
	if err == nil {
		var home string
		home, err = prepareCodexReviewerHome(l.dataDir, base, spec.ProviderConversationID, spec.AgentSessionID)
		if err == nil {
			env[codexHomeEnv] = home
			// Codex keeps its thread database here when set, whatever CODEX_HOME says.
			env[codexSQLiteHomeEnv] = home
			return
		}
	}
	slog.Warn("codex reviewer runs in the login's own Codex home; its chat will be listed there",
		"review", spec.ReviewSessionID, "error", err)
}

// codexLoginHome is the home the reviewer would use without isolation: the
// account's or project's CODEX_HOME, else the daemon's, else ~/.codex.
func codexLoginHome(env map[string]string) (string, error) {
	home := strings.TrimSpace(env[codexHomeEnv])
	if home == "" {
		home = strings.TrimSpace(os.Getenv(codexHomeEnv))
	}
	if home == "" {
		userHome, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		home = filepath.Join(userHome, ".codex")
	}
	return filepath.Abs(home)
}

func prepareCodexReviewerHome(dataDir, base string, threadIDs ...string) (string, error) {
	root, err := filepath.Abs(filepath.Join(dataDir, "codex-reviewer"))
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(filepath.Join(base, "auth.json")); err != nil {
		return "", fmt.Errorf("no auth.json to share: %w", err)
	}
	// One home per login, all on the same threads, so a reviewer that moves to
	// another account can still resume.
	key := sha256.Sum256([]byte(base))
	home := filepath.Join(root, "homes", hex.EncodeToString(key[:8]))
	if err := os.MkdirAll(home, 0o700); err != nil {
		return "", err
	}
	for _, name := range []string{"sessions", "archived_sessions"} {
		shared := filepath.Join(root, name)
		if err := os.MkdirAll(shared, 0o700); err != nil {
			return "", err
		}
		if err := ensureSymlink(shared, filepath.Join(home, name)); err != nil {
			return "", err
		}
	}
	for _, name := range codexReviewerShared {
		target := filepath.Join(base, name)
		if _, err := os.Stat(target); errors.Is(err, fs.ErrNotExist) {
			continue
		} else if err != nil {
			return "", err
		}
		if err := ensureSymlink(target, filepath.Join(home, name)); err != nil {
			return "", err
		}
	}
	for _, id := range threadIDs {
		if err := adoptCodexRollout(base, filepath.Join(root, "sessions"), strings.TrimSpace(id)); err != nil {
			return "", err
		}
	}
	return home, nil
}

// ensureSymlink makes link point at target. It replaces a link that points
// elsewhere and refuses to touch anything that is not a link.
func ensureSymlink(target, link string) error {
	info, err := os.Lstat(link)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return err
	case info.Mode()&os.ModeSymlink == 0:
		return fmt.Errorf("%s exists and is not a link to %s", link, target)
	default:
		if dest, err := os.Readlink(link); err == nil && dest == target {
			return nil
		}
		if err := os.Remove(link); err != nil {
			return err
		}
	}
	if err := os.Symlink(target, link); err != nil {
		// A reviewer launching at the same time may have made it first.
		if dest, readErr := os.Readlink(link); readErr == nil && dest == target {
			return nil
		}
		return err
	}
	return nil
}

// adoptCodexRollout copies the rollout of a reviewer thread that was started
// before reviewers had their own home, so it can still be resumed. The original
// is only read.
func adoptCodexRollout(base, sessions, id string) error {
	if id == "" || strings.ContainsAny(id, `/\*?[`) {
		return nil
	}
	pattern := filepath.Join("*", "*", "*", "rollout-*-"+id+".jsonl")
	if have, err := filepath.Glob(filepath.Join(sessions, pattern)); err != nil || len(have) > 0 {
		return err
	}
	source := filepath.Join(base, "sessions")
	// An account home links its sessions to the computer's own.
	if resolved, err := filepath.EvalSymlinks(source); err == nil {
		source = resolved
	}
	found, err := filepath.Glob(filepath.Join(source, pattern))
	if err != nil || len(found) == 0 {
		return err
	}
	rel, err := filepath.Rel(source, found[0])
	if err != nil {
		return err
	}
	return copyFileAtomically(found[0], filepath.Join(sessions, rel))
}

func copyFileAtomically(src, dst string) (err error) {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	out, err := os.CreateTemp(filepath.Dir(dst), ".adopt-*")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = out.Close()
			_ = os.Remove(out.Name())
		}
	}()
	if _, err = io.Copy(out, in); err != nil {
		return err
	}
	if err = out.Close(); err != nil {
		return err
	}
	return os.Rename(out.Name(), dst)
}
