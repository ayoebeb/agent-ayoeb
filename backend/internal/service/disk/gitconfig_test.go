package disk

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestGitConfigDeniesEveryKeyThatCanRunSomething(t *testing.T) {
	for _, tc := range []struct{ name, config string }{
		{"filter.lfs.clean", "[filter \"lfs\"]\n\tclean = x"},
		{"filter.x.process", "[filter.x]\n\tprocess = x"},
		{"core.fsmonitor", "[core]\n\tfsmonitor = false"},
		{"core.hookspath", "[core]\n\thooksPath = h"},
		{"core.sshcommand", "[CORE]\n\tsshCommand = x"},
		{"core.gitproxy", "[core]\n\tgitProxy = x"},
		{"core.alternaterefscommand", "[core]\n\talternateRefsCommand = x"},
		{"core.worktree", "[core]\n\tworktree = /elsewhere"},
		{"diff.external", "[diff]\n\texternal = x"},
		{"diff.pdf.command", "[diff \"pdf\"]\n\tcommand = x"},
		{"diff.pdf.textconv", "[diff \"pdf\"]\n\ttextconv = x"},
		{"merge.ours.driver", "[merge \"ours\"]\n\tdriver = x"},
		{"credential.helper", "[credential]\n\thelper = x"},
		{"credential.https://x.helper", "[credential \"https://x\"]\n\thelper = x"},
		{"url.ssh://x/.insteadof", "[url \"ssh://x/\"]\n\tinsteadOf = gh:"},
		{"url.ssh://x/.pushinsteadof", "[url \"ssh://x/\"]\n\tpushInsteadOf = gh:"},
		{"include.path", "[include]\n\tpath = more"},
		{"includeif.gitdir:~/x.path", "[includeIf \"gitdir:~/x\"]\n\tpath = more"},
		{"remote.origin.uploadpack", "[remote \"origin\"]\n\tuploadpack = x"},
		{"remote.origin.promisor", "[remote \"origin\"]\n\tpromisor = true"},
		{"gpg.program", "[gpg]\n\tprogram = x"},
		{"gpg.ssh.program", "[gpg \"ssh\"]\n\tprogram = x"},
		{"alias.st", "[alias]\n\tst = !x"},
		{"protocol.ext.allow", "[protocol \"ext\"]\n\tallow = always"},
		{"extensions.partialclone", "[extensions]\n\tpartialClone = origin"},

		// Spellings git accepts must not hide a key.
		{"core.fsmonitor", "[core] fsmonitor = x"},
		{"core.fsmonitor", "\ufeff[core]\r\n\tfsmonitor\r\n"},
		{"core.fsmonitor", "# [safe]\n[core]\n\tautocrlf = \"a;#\" ; comment\n\tfsmonitor = x"},
		{"core.fsmonitor", "[core]\n\teditor = a \\\nb\n\tfsmonitor = x"},
	} {
		dir := t.TempDir()
		writeConfig(t, dir, tc.config)
		_, err := inspectRepository(dir)
		if err == nil || !strings.Contains(err.Error(), "sets "+tc.name) {
			t.Errorf("%q: err = %v, want it to name %s", tc.config, err, tc.name)
		}
	}
}

func writeConfig(t *testing.T, dir, config string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".git", "config"), []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestGitConfigAllowsAnOrdinaryRepositoryAndRefusesWhatItCannotRead(t *testing.T) {
	ordinary := "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tautocrlf = true\n" +
		"[extensions]\n\tworktreeConfig = true\n[remote \"origin\"]\n\turl = https://github.com/o/r.git\n" +
		"\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch \"main\"]\n\tremote = origin\n\tmerge = refs/heads/main\n"
	dir := t.TempDir()
	writeConfig(t, dir, ordinary)
	config, err := inspectRepository(dir)
	if err != nil || config.remoteURL() != "https://github.com/o/r.git" || !config.sets("core.autocrlf") {
		t.Fatalf("ordinary config: %+v, %v", config, err)
	}

	for name, config := range map[string]string{
		"unclosed section": "[core\n", "unclosed quote": "[core]\n\ta = \"x\n", "unknown escape": "[core]\n\ta = \\q\n",
		"key without section": "a = 1\n", "stray text": "[core]\n\t= 1\n",
	} {
		dir := t.TempDir()
		writeConfig(t, dir, config)
		if _, err := inspectRepository(dir); err == nil {
			t.Errorf("%s: accepted %q", name, config)
		}
	}
	if _, err := inspectRepository(t.TempDir()); err == nil {
		t.Error("a directory without .git was accepted")
	}
	missing := t.TempDir()
	if err := os.MkdirAll(filepath.Join(missing, ".git"), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := inspectRepository(missing); err == nil {
		t.Error("a repository without a readable config was accepted")
	}
}

func TestGithubRemoteAcceptsOnlyGitHub(t *testing.T) {
	for address, want := range map[string]string{
		"https://github.com/o/r":                  "https://github.com/o/r.git",
		"https://token@github.com/o/r.git":        "https://github.com/o/r.git",
		"git@github.com:o/r.git":                  "git@github.com:o/r.git",
		"ssh://git@github.com/o/r":                "git@github.com:o/r.git",
		"https://gitlab.com/o/r":                  "",
		"https://github.com.evil.example/o/r":     "",
		"git@github.com:-oProxyCommand=x/r":       "",
		"ssh://-oProxyCommand=x@github.com/o/r":   "",
		"ext::sh -c x":                            "",
		"../other":                                "",
		"/srv/repo.git":                           "",
		"file:///srv/repo.git":                    "",
		"https://github.com/o/r/../../x":          "",
		"https://evil.example/@github.com/o/r":    "",
		"https://evil.example#@github.com/o/r":    "",
		"git@github.com:o/r.git --upload-pack=id": "",
	} {
		got, ok := githubRemote(address)
		if got != want || ok != (want != "") {
			t.Errorf("githubRemote(%q) = %q, %v; want %q", address, got, ok, want)
		}
	}
}

// A checkout whose config names a program gets no git command at all.
func TestReportRunsNoGitWhereTheConfigNamesAProgram(t *testing.T) {
	for _, key := range []string{"core.sshCommand", "filter.x.clean"} {
		t.Run(key, func(t *testing.T) {
			f := newFixture(t)
			done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
			f.session("proj-1", done, true)
			marker := filepath.Join(f.root, "program-ran")
			gitRun(t, f.repo, "config", key, "echo ran > '"+filepath.ToSlash(marker)+"'")
			// A changed time makes status read the file, which would run a filter.
			if err := os.WriteFile(filepath.Join(done, ".gitattributes"), []byte("* filter=x\n"), 0o600); err != nil {
				t.Fatal(err)
			}

			report := f.report(t)
			got := row(t, report, "proj-1")
			if got.Git.Status != GitUnknown || got.Verdict != VerdictUnknown || got.Rule != RuleGitUnknown {
				t.Fatalf("row = %+v", got)
			}
			if !slices.ContainsFunc(report.Warnings, func(w string) bool { return strings.Contains(w, "sets "+strings.ToLower(key)) }) {
				t.Fatalf("warnings = %v", report.Warnings)
			}
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Fatalf("the configured program ran (stat: %v)", err)
			}
		})
	}
}

func TestReportReadsTheWorktreeConfigAndLeavesCheckedOutSubmodulesUnknown(t *testing.T) {
	f := newFixture(t)
	own := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", own, true)
	gitRun(t, f.repo, "config", "extensions.worktreeConfig", "true")
	gitRun(t, own, "config", "--worktree", "core.fsmonitor", "true")
	nested := f.worktree(t, f.managed("proj-2"), "ao/proj-2/root")
	f.session("proj-2", nested, true)
	gitRun(t, nested, "update-index", "--add", "--cacheinfo", "160000,1234567890123456789012345678901234567890,sub")
	writeFile(t, filepath.Join(nested, "sub", ".git"), 3)
	// A submodule nobody checked out is not entered by git, so it hides nothing.
	unused := f.worktree(t, f.managed("proj-3"), "ao/proj-3/root")
	f.session("proj-3", unused, true)
	gitRun(t, unused, "update-index", "--add", "--cacheinfo", "160000,1234567890123456789012345678901234567890,sub")
	if err := os.Mkdir(filepath.Join(unused, "sub"), 0o750); err != nil {
		t.Fatal(err)
	}

	report := f.report(t)
	for _, name := range []string{"proj-1", "proj-2"} {
		if got := row(t, report, name); got.Git.Status != GitUnknown || got.Verdict == VerdictYes {
			t.Errorf("%s = %+v (warnings %v)", name, got, report.Warnings)
		}
	}
	if got := row(t, report, "proj-3"); got.Git.Status != GitDirty {
		t.Errorf("proj-3 = %+v (warnings %v), want its state read", got, report.Warnings)
	}
}
