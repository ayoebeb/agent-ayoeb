-- +goose Up
-- The daemon's periodic loops (preview poller, terminal titles, reaper,
-- observers, chat sweeps) only care about the few live sessions, but the
-- table keeps every terminated session too. These partial indexes hold only
-- the live rows, so a loop reads a page or two instead of scanning the table
-- and the prompts stored in it.
CREATE INDEX idx_sessions_live ON sessions (project_id, num) WHERE is_terminated = 0;
-- Covers the preview poller's query, which runs several times a second.
CREATE INDEX idx_sessions_live_worker_preview
    ON sessions (id, workspace_path, preview_url, preview_revision)
    WHERE is_terminated = 0 AND kind = 'worker';

-- +goose Down
DROP INDEX idx_sessions_live_worker_preview;
DROP INDEX idx_sessions_live;
