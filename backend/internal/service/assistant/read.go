package assistant

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

const (
	// MaxReadBytes is the most of one file the assistant reads at once.
	MaxReadBytes = 200 * 1024
	maxListed    = 200
	// MaxPhotoBytes is the biggest photo the assistant can look at. The phone
	// and the desktop shrink photos before they are sent, so this is generous.
	MaxPhotoBytes = 6 * 1024 * 1024
)

// ReadResult is what one read gives back: text, or a photo to look at.
type ReadResult struct {
	Text     string
	MIMEType string // set for a photo
	Data     []byte // the photo's bytes
}

// Read lets the assistant read a file or list a folder inside two places and
// nowhere else: the memory folder the owner pointed to, and the assistant's own
// folder (its chat's workspace). It is the assistant's only way to read files:
// its chat has no file tools. The path is resolved the way the operating system
// resolves it (links, "..", drive letters, network paths) before it is compared
// with the two folders, so a path that only looks inside is refused.
func (s *Service) Read(ctx context.Context, caller domain.SessionID, path string) (ReadResult, error) {
	if err := s.requireAssistant(ctx, caller); err != nil {
		return ReadResult{}, err
	}
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		return ReadResult{}, err
	}
	rec, ok, err := s.store.GetSession(ctx, caller)
	if err != nil {
		return ReadResult{}, err
	}
	var roots []string
	if folder := strings.TrimSpace(st.MemoryFolder); folder != "" {
		roots = append(roots, folder)
	}
	if ok && strings.TrimSpace(rec.Metadata.WorkspacePath) != "" {
		roots = append(roots, rec.Metadata.WorkspacePath)
	}
	return readFile(roots, path)
}

// errOutside is what every refused path gets, so nothing tells whether a file
// outside the two folders exists.
var errOutside = apierr.Invalid("ASSISTANT_READ_OUTSIDE", "That path is not in the memory folder or in your own folder", nil)

// readInside is readFile for callers that only want text.
func readInside(roots []string, path string) (string, error) {
	res, err := readFile(roots, path)
	return res.Text, err
}

func readFile(roots []string, path string) (ReadResult, error) {
	path = strings.TrimSpace(path)
	if path == "" || strings.ContainsRune(path, 0) {
		return ReadResult{}, apierr.Invalid("ASSISTANT_READ_PATH_REQUIRED", "Say which file or folder to read", nil)
	}
	if len(roots) == 0 {
		return ReadResult{}, errOutside
	}
	resolved, err := resolveInside(roots, path)
	if err != nil {
		return ReadResult{}, err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return ReadResult{}, errMissing
	}
	if info.IsDir() {
		entries, err := os.ReadDir(resolved)
		if err != nil {
			return ReadResult{}, apierr.Invalid("ASSISTANT_READ_FAILED", "That folder cannot be read", nil)
		}
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			name := entry.Name()
			if entry.IsDir() {
				name += "/"
			}
			names = append(names, name)
		}
		sort.Strings(names)
		if len(names) > maxListed {
			names = append(append([]string(nil), names[:maxListed]...), fmt.Sprintf("... and %d more", len(entries)-maxListed))
		}
		return ReadResult{Text: strings.Join(names, "\n")}, nil
	}
	if !info.Mode().IsRegular() {
		return ReadResult{}, errOutside
	}
	file, err := os.Open(resolved)
	if err != nil {
		return ReadResult{}, apierr.Invalid("ASSISTANT_READ_FAILED", "That file cannot be read", nil)
	}
	defer func() { _ = file.Close() }()
	// Sniff the first bytes before reading more: a photo may be read up to
	// MaxPhotoBytes, anything else only up to MaxReadBytes.
	head := make([]byte, 512)
	n, err := io.ReadFull(file, head)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return ReadResult{}, apierr.Invalid("ASSISTANT_READ_FAILED", "That file cannot be read", nil)
	}
	head = head[:n]
	mime := photoType(head)
	limit := int64(MaxReadBytes)
	if mime != "" {
		limit = MaxPhotoBytes
	}
	rest, err := io.ReadAll(io.LimitReader(file, limit+1-int64(len(head))))
	if err != nil {
		return ReadResult{}, apierr.Invalid("ASSISTANT_READ_FAILED", "That file cannot be read", nil)
	}
	data := make([]byte, 0, len(head)+len(rest))
	data = append(data, head...)
	data = append(data, rest...)
	if mime != "" {
		if len(data) > MaxPhotoBytes {
			return ReadResult{}, apierr.Invalid("ASSISTANT_READ_TOO_BIG", "That photo is too big to look at", nil)
		}
		return ReadResult{Text: "Photo: " + filepath.Base(resolved), MIMEType: mime, Data: data}, nil
	}
	truncated := len(data) > MaxReadBytes
	if truncated {
		data = data[:MaxReadBytes]
	}
	if !utf8.Valid(data) && !truncated || strings.ContainsRune(string(data), 0) {
		return ReadResult{}, apierr.Invalid("ASSISTANT_READ_NOT_TEXT", "That file is not text", nil)
	}
	text := strings.ToValidUTF8(string(data), "")
	if truncated {
		text += "\n[cut off: the file is longer than 200 KB]"
	}
	return ReadResult{Text: text}, nil
}

// photoType says which kind of photo the bytes are, judged by the bytes and not
// by the name, or "" when they are not a photo the model can look at.
func photoType(data []byte) string {
	head := data
	if len(head) > 512 {
		head = head[:512]
	}
	switch mime := http.DetectContentType(head); mime {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return mime
	}
	return ""
}

// resolveInside returns the resolved path of `path` when it lies inside one of the
// roots. A relative path is taken relative to the first root.
func resolveInside(roots []string, path string) (string, error) {
	candidates := []string{path}
	if !filepath.IsAbs(path) {
		// A relative path is looked for in each folder in turn: the memory folder
		// first, then the assistant's own folder (where a photo's path points).
		candidates = candidates[:0]
		for _, root := range roots {
			candidates = append(candidates, filepath.Join(root, path))
		}
	}
	missing := false
	for _, candidate := range candidates {
		resolved, err := realPath(candidate)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				return "", errOutside
			}
			// Nothing there. It is only "missing" when the place it would be in is
			// inside a folder the assistant may read; otherwise it is "outside", so
			// a refusal never points at the wrong reason.
			if inside, ok := nearestExisting(candidate); ok && withinAny(roots, inside) {
				missing = true
				continue
			}
			return "", errOutside
		}
		if withinAny(roots, resolved) {
			return resolved, nil
		}
		return "", errOutside
	}
	if missing {
		return "", errMissing
	}
	return "", errOutside
}

var errMissing = apierr.Invalid("ASSISTANT_READ_MISSING", "There is nothing at that path", nil)

// nearestExisting returns the resolved path of the closest folder above path that exists.
func nearestExisting(path string) (string, bool) {
	for dir := filepath.Dir(filepath.Clean(path)); ; dir = filepath.Dir(dir) {
		if resolved, err := realPath(dir); err == nil {
			return resolved, true
		}
		if dir == filepath.Dir(dir) {
			return "", false
		}
	}
}

// withinAny reports whether path lies in one of the roots (after resolving them).
func withinAny(roots []string, path string) bool {
	for _, root := range roots {
		if realRoot, err := realPath(root); err == nil && within(realRoot, path) {
			return true
		}
	}
	return false
}

// within reports whether path is root or lies below it. Different drives and
// network shares have no relative path, so they are never within.
func within(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	if err != nil || filepath.IsAbs(rel) {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}
