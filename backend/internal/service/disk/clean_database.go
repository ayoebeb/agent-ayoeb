package disk

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

const (
	// vacuumPages is how many free pages one step gives back (2 MB at 4 KB a
	// page), so the database writer is held for a fraction of a second.
	vacuumPages = 512
	vacuumPause = 50 * time.Millisecond
	// vacuumHeadroom is the free disk space wanted on top of what is returned:
	// the pages that move are written to the write-ahead log first.
	vacuumHeadroom = int64(2) << 30
	// emptiedPageShare estimates how much of the pruned bytes ends up in whole
	// free pages: emptied rows leave partly filled pages that only new writes
	// reuse. Measured on a 1.7 GB database: about half.
	emptiedPageShare = 2
)

func (s *Service) databasePath() string { return filepath.Join(s.deps.DataDir, "ao.db") }

func (s *Service) planDatabase(ctx context.Context, plan *CleanPlan) {
	path := s.databasePath()
	keep := func(kind CleanKind, reason string) {
		plan.Kept = append(plan.Kept, CleanKept{Kind: kind, Path: path, Reason: reason})
	}
	if s.deps.CleanStore == nil {
		keep(CleanDatabaseEvents, "the database cannot be cleaned here")
		return
	}
	var prunable int64
	ended, err := s.deps.CleanStore.PrunableProviderEvents(ctx, s.deps.Now().Add(-eventKeep))
	switch {
	case err != nil:
		keep(CleanDatabaseEvents, "the events could not be sized: "+err.Error())
	case len(ended) == 0:
		keep(CleanDatabaseEvents, "no session that ended more than 7 days ago still has raw provider events")
	default:
		item := CleanItem{Kind: CleanDatabaseEvents, Path: path, ended: ended}
		for _, session := range ended {
			item.Bytes += session.Bytes
			item.Count += session.Rows
		}
		prunable = item.Bytes
		item.Reason = fmt.Sprintf("raw provider events of %d sessions that ended more than 7 days ago; chats stay as they are", len(ended))
		plan.Items = append(plan.Items, item)
	}

	space, err := s.deps.CleanStore.DatabaseSpace(ctx)
	switch {
	case err != nil:
		keep(CleanDatabaseSpace, "the free space in the database could not be read: "+err.Error())
	case !space.Incremental:
		keep(CleanDatabaseSpace, "the database cannot give space back in small steps; a full rewrite would block AO")
	case space.FreePages*space.PageSize+prunable/emptiedPageShare < vacuumPages*space.PageSize:
		keep(CleanDatabaseSpace, "the database file holds almost no free space")
	default:
		plan.Items = append(plan.Items, CleanItem{
			Kind: CleanDatabaseSpace, Path: path, Bytes: space.FreePages*space.PageSize + prunable/emptiedPageShare,
			Reason: "give the free pages of the database file back to the disk, in small steps while AO keeps running (the size is an estimate)",
		})
	}
}

func (s *Service) applyDatabaseEvents(ctx context.Context, log *cleanLog, item CleanItem, outcome *CleanOutcome) error {
	cutoff := s.deps.Now().Add(-eventKeep)
	var failed int
	var first error
	for _, session := range item.ended {
		if !session.EndedAt.Before(cutoff) {
			continue
		}
		rows, bytes, err := s.deps.CleanStore.PruneProviderEvents(ctx, session)
		if rows > 0 {
			outcome.Removed = true
			outcome.Count += rows
			outcome.Bytes += bytes
			if err := log.removed(CleanDatabaseEvents, item.Path, bytes, string(session.SessionID),
				fmt.Sprintf("%d raw provider events; session ended %s", rows, session.EndedAt.UTC().Format(time.DateOnly))); err != nil {
				return err
			}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			failed++
			if first == nil {
				first = err
			}
		}
	}
	switch {
	case failed > 0:
		outcome.Skipped = fmt.Sprintf("%d sessions could not be pruned: %v", failed, first)
	case outcome.Count < item.Count:
		outcome.Skipped = fmt.Sprintf("%d rows were left: their session was restored or already pruned", item.Count-outcome.Count)
	}
	return nil
}

// applyDatabaseSpace returns free pages to the disk a few megabytes at a time. It
// never rewrites the whole file.
func (s *Service) applyDatabaseSpace(ctx context.Context, log *cleanLog, item CleanItem, outcome *CleanOutcome) error {
	store := s.deps.CleanStore
	space, err := store.DatabaseSpace(ctx)
	if err != nil {
		outcome.Skipped = "the free space in the database could not be read: " + err.Error()
		return nil
	}
	if !space.Incremental {
		outcome.Skipped = "the database cannot give space back in small steps"
		return nil
	}
	if space.FreePages == 0 {
		outcome.Skipped = "the database file holds no free pages"
		return nil
	}
	volume, err := volumeUsage(s.deps.DataDir)
	if err != nil {
		outcome.Skipped = "free disk space could not be read: " + err.Error()
		return nil
	}
	if want := space.FreePages*space.PageSize + vacuumHeadroom; volume.FreeBytes < want {
		outcome.Skipped = fmt.Sprintf("not enough free disk space: %s free, %s wanted", gigabytes(volume.FreeBytes), gigabytes(want))
		return nil
	}
	size := func() int64 {
		info, err := os.Stat(item.Path)
		if err != nil {
			return 0
		}
		return info.Size()
	}
	before := size()
	var returned int64
	for left := space.FreePages; left > 0; {
		if err := store.IncrementalVacuum(ctx, vacuumPages); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			outcome.Skipped = err.Error()
			break
		}
		next, err := store.DatabaseSpace(ctx)
		if err != nil {
			outcome.Skipped = err.Error()
			break
		}
		// Others write meanwhile; stop once a step no longer helps.
		if next.FreePages >= left {
			break
		}
		returned += (left - next.FreePages) * space.PageSize
		left = next.FreePages
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(vacuumPause):
		}
	}
	if err := store.CheckpointPassive(ctx); err != nil && outcome.Skipped == "" {
		outcome.Skipped = "the file shrinks at the next checkpoint: " + err.Error()
	}
	if returned == 0 {
		return nil
	}
	outcome.Removed = true
	outcome.Bytes = returned
	if shrunk := before - size(); shrunk < returned && outcome.Skipped == "" {
		outcome.Skipped = "the file shrinks further once the database checkpoints its write-ahead log"
	}
	return log.removed(CleanDatabaseSpace, item.Path, returned, "", "free pages returned to the disk")
}
