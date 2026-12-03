package disk

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"time"
)

// The cleanup log is written ahead: "removing" is appended and flushed to disk
// before a file is removed, so nothing is ever removed without a record, also
// when the disk fills up halfway. "removed" or "not removed" follows.

// logFile is what the log needs of its file.
type logFile interface {
	io.Writer
	Sync() error
	Close() error
}

// cleanLog is the append-only record of a cleanup.
type cleanLog struct {
	file   logFile
	planID string
	now    func() time.Time
}

// The events of one removal.
const (
	logRemoving   = "removing"
	logRemoved    = "removed"
	logNotRemoved = "not removed"
)

// cleanLogEntry is one line of the log, a JSON object.
type cleanLogEntry struct {
	Time   time.Time `json:"time"`
	PlanID string    `json:"planId"`
	Event  string    `json:"event"`
	Kind   CleanKind `json:"kind"`
	Path   string    `json:"path"`
	Bytes  int64     `json:"bytes"`
	Reason string    `json:"reason"`
}

// openCleanLog opens the log for appending. A link or anything but a plain file
// at its path is refused.
func (s *Service) openCleanLog(planID string) (*cleanLog, error) {
	path := s.cleanLogPath()
	info, err := os.Lstat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return nil, err
	case !info.Mode().IsRegular():
		return nil, fmt.Errorf("%s is not a plain file", path)
	}
	opened, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	var file logFile = opened
	if s.deps.wrapLog != nil {
		file = s.deps.wrapLog(file)
	}
	return &cleanLog{file: file, planID: planID, now: s.deps.Now}, nil
}

func (l *cleanLog) append(event, path string, bytes int64, reason string) error {
	line, err := json.Marshal(cleanLogEntry{
		Time: l.now().UTC(), PlanID: l.planID, Event: event, Kind: CleanGoCache,
		Path: path, Bytes: bytes, Reason: reason,
	})
	if err == nil {
		_, err = l.file.Write(append(line, '\n'))
	}
	if err != nil {
		return fmt.Errorf("the cleanup log cannot be written, so the cleanup stopped: %w", err)
	}
	return nil
}

// removing records a removal that is about to happen and waits until the record
// is on disk. An error means the file must stay.
func (l *cleanLog) removing(path string, bytes int64, reason string) error {
	if err := l.append(logRemoving, path, bytes, reason); err != nil {
		return err
	}
	if err := l.file.Sync(); err != nil {
		return fmt.Errorf("the cleanup log cannot be written, so the cleanup stopped: %w", err)
	}
	return nil
}

func (l *cleanLog) close() error { return l.file.Close() }
