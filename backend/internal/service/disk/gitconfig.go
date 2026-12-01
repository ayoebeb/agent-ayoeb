package disk

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// A repository's config can name programs git runs while it only looks:
// filters, a file monitor, an SSH command. The report meets checkouts it knows
// nothing about, so it reads their config as plain text first and runs no git
// command in one that sets such a key.

// maxGitConfig bounds one config file.
const maxGitConfig = 1 << 20

type gitSetting struct {
	section, subsection, key, value string
}

func (s gitSetting) name() string {
	if s.subsection == "" {
		return s.section + "." + s.key
	}
	return s.section + "." + s.subsection + "." + s.key
}

// denied reports a setting that rules git out for a repository.
func (s gitSetting) denied() bool {
	switch s.section {
	case "filter", "credential", "gpg", "alias", "include", "includeif":
		return true
	case "core":
		// worktree would have git look at another directory than the one measured.
		return slices.Contains([]string{"fsmonitor", "hookspath", "sshcommand", "gitproxy", "alternaterefscommand", "worktree"}, s.key)
	case "diff":
		return (s.subsection == "" && s.key == "external") || (s.subsection != "" && (s.key == "command" || s.key == "textconv"))
	case "merge":
		return s.subsection != "" && s.key == "driver"
	case "url":
		return s.key == "insteadof" || s.key == "pushinsteadof"
	case "remote":
		return s.key == "uploadpack" || s.key == "promisor"
	case "protocol":
		return s.subsection == "ext"
	case "extensions":
		return s.key == "partialclone"
	}
	return false
}

var errGitConfig = errors.New("its git config cannot be understood")

// parseGitConfig reads git's config format. Anything it does not understand is
// an error: a setting it skipped could be one git obeys.
func parseGitConfig(data []byte) ([]gitSetting, error) {
	text := strings.ReplaceAll(strings.TrimPrefix(string(data), "\ufeff"), "\r\n", "\n")
	letter := func(c byte) bool { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') }
	named := func(c byte) bool { return letter(c) || (c >= '0' && c <= '9') || c == '-' }
	skipLine := func(i int) int {
		if end := strings.IndexByte(text[i:], '\n'); end >= 0 {
			return i + end + 1
		}
		return len(text)
	}
	blanks := func(i int) int {
		for i < len(text) && (text[i] == ' ' || text[i] == '\t') {
			i++
		}
		return i
	}

	var settings []gitSetting
	section, subsection := "", ""
	for i := 0; i < len(text); {
		switch c := text[i]; {
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			i++
		case c == '#' || c == ';':
			i = skipLine(i)
		case c == '[':
			start := i + 1
			i = start
			for i < len(text) && (named(text[i]) || text[i] == '.') {
				i++
			}
			section = strings.ToLower(text[start:i])
			i = blanks(i)
			if i < len(text) && text[i] == '"' {
				var quoted strings.Builder
				for i++; i < len(text) && text[i] != '"' && text[i] != '\n'; i++ {
					if text[i] == '\\' && i+1 < len(text) {
						i++
					}
					quoted.WriteByte(text[i])
				}
				if i >= len(text) || text[i] != '"' {
					return nil, errGitConfig
				}
				subsection = quoted.String()
				i++
			} else {
				// The old [section.subsection] spelling.
				section, subsection, _ = strings.Cut(section, ".")
			}
			if section == "" || i >= len(text) || text[i] != ']' {
				return nil, errGitConfig
			}
			i++
		case letter(c):
			start := i
			for i < len(text) && named(text[i]) {
				i++
			}
			setting := gitSetting{section: section, subsection: subsection, key: strings.ToLower(text[start:i])}
			i = blanks(i)
			switch {
			case section == "":
				return nil, errGitConfig
			case i >= len(text) || text[i] == '\n':
			case text[i] == '#' || text[i] == ';':
				i = skipLine(i)
			case text[i] == '=':
				var err error
				if setting.value, i, err = parseGitValue(text, blanks(i+1)); err != nil {
					return nil, err
				}
			default:
				return nil, errGitConfig
			}
			settings = append(settings, setting)
		default:
			return nil, errGitConfig
		}
	}
	return settings, nil
}

// parseGitValue reads a value from text[i:] and returns where it ended.
func parseGitValue(text string, i int) (string, int, error) {
	var value strings.Builder
	quoted := false
	for ; i < len(text); i++ {
		switch c := text[i]; {
		case c == '\n':
			if quoted {
				return "", i, errGitConfig
			}
			return strings.TrimRight(value.String(), " \t"), i + 1, nil
		case c == '\\':
			i++
			if i >= len(text) {
				return "", i, errGitConfig
			}
			switch text[i] {
			case '\n': // the value goes on
			case '\\', '"':
				value.WriteByte(text[i])
			case 'n':
				value.WriteByte('\n')
			case 't':
				value.WriteByte('\t')
			case 'b':
				value.WriteByte('\b')
			default:
				return "", i, errGitConfig
			}
		case c == '"':
			quoted = !quoted
		case !quoted && (c == '#' || c == ';'):
			if end := strings.IndexByte(text[i:], '\n'); end >= 0 {
				i += end
			} else {
				i = len(text) - 1
			}
			return strings.TrimRight(value.String(), " \t"), i + 1, nil
		default:
			value.WriteByte(c)
		}
	}
	if quoted {
		return "", i, errGitConfig
	}
	return strings.TrimRight(value.String(), " \t"), i, nil
}

// repoConfig is what a checkout's own config says.
type repoConfig struct {
	settings []gitSetting
}

func (r repoConfig) sets(name string) bool {
	return slices.ContainsFunc(r.settings, func(s gitSetting) bool { return s.name() == name })
}

// remoteURL is origin's address, or else the first remote's.
func (r repoConfig) remoteURL() string {
	first := ""
	for _, s := range r.settings {
		if s.section != "remote" || s.key != "url" {
			continue
		}
		if s.subsection == "origin" {
			return s.value
		}
		if first == "" {
			first = s.value
		}
	}
	return first
}

// gitDirs finds a checkout's git directory and the one it shares, without git.
func gitDirs(dir string) (gitDir, commonDir string, err error) {
	dotGit := filepath.Join(dir, ".git")
	info, err := os.Stat(dotGit)
	if err != nil {
		return "", "", err
	}
	resolve := func(base, target string) string {
		target = filepath.FromSlash(strings.TrimSpace(target))
		if filepath.IsAbs(target) {
			return target
		}
		return filepath.Join(base, target)
	}
	gitDir = dotGit
	if !info.IsDir() {
		data, err := readBounded(dotGit)
		if err != nil {
			return "", "", err
		}
		target, ok := strings.CutPrefix(string(data), "gitdir:")
		if !ok {
			return "", "", errors.New(".git does not name a git directory")
		}
		gitDir = resolve(dir, target)
	}
	shared, err := readBounded(filepath.Join(gitDir, "commondir"))
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return gitDir, gitDir, nil
	case err != nil:
		return "", "", err
	}
	return gitDir, resolve(gitDir, string(shared)), nil
}

func readBounded(path string) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxGitConfig {
		return nil, fmt.Errorf("%s is not a small regular file", path)
	}
	return os.ReadFile(path)
}

// inspectRepository reads the config of the checkout at dir. An error means git
// must not be run there.
func inspectRepository(dir string) (repoConfig, error) {
	var config repoConfig
	gitDir, commonDir, err := gitDirs(dir)
	if err != nil {
		return config, fmt.Errorf("its git directory cannot be read: %w", err)
	}
	for _, file := range []struct {
		path     string
		optional bool
	}{
		{path: filepath.Join(commonDir, "config")},
		{path: filepath.Join(gitDir, "config.worktree"), optional: true},
	} {
		data, err := readBounded(file.path)
		if file.optional && errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return config, fmt.Errorf("its git config cannot be read: %w", err)
		}
		settings, err := parseGitConfig(data)
		if err != nil {
			return config, err
		}
		config.settings = append(config.settings, settings...)
	}
	for _, setting := range config.settings {
		if setting.denied() {
			return config, fmt.Errorf("its git config sets %s", setting.name())
		}
	}
	return config, nil
}
