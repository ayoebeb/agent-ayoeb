package disk

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"
)

// cleanLog is the append-only record of what a cleanup removed.
type cleanLog struct {
	file   *os.File
	planID string
	now    func() time.Time
}

// cleanLogEntry is one removal, one JSON object per line.
type cleanLogEntry struct {
	Time      time.Time `json:"time"`
	PlanID    string    `json:"planId"`
	Kind      CleanKind `json:"kind"`
	Path      string    `json:"path"`
	Bytes     int64     `json:"bytes"`
	SessionID string    `json:"sessionId,omitempty"`
	Reason    string    `json:"reason"`
}

// openCleanLog opens the log for appending. A link or anything but a plain file
// at its path is refused.
func openCleanLog(path, planID string, now func() time.Time) (*cleanLog, error) {
	info, err := os.Lstat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return nil, err
	case !info.Mode().IsRegular():
		return nil, fmt.Errorf("%s is not a plain file", path)
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	return &cleanLog{file: file, planID: planID, now: now}, nil
}

// removed writes one removal down. An error means the cleanup must stop.
func (l *cleanLog) removed(kind CleanKind, path string, bytes int64, sessionID, reason string) error {
	line, err := json.Marshal(cleanLogEntry{
		Time: l.now().UTC(), PlanID: l.planID, Kind: kind, Path: path,
		Bytes: bytes, SessionID: sessionID, Reason: reason,
	})
	if err != nil {
		return fmt.Errorf("write cleanup log: %w", err)
	}
	if _, err := l.file.Write(append(line, '\n')); err != nil {
		return fmt.Errorf("write cleanup log: %w", err)
	}
	return nil
}

func (l *cleanLog) close() error { return l.file.Close() }
