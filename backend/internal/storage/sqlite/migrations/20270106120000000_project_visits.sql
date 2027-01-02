-- +goose Up
-- The last time the owner opened a project, so "where was I" can tell a return after a
-- few days from a glance, and for how many days away the line still waits for the
-- owner to close it (0: none). Nothing else is kept: no facts, no text.
CREATE TABLE project_visits (
    project_id   TEXT PRIMARY KEY,
    visited_ms   INTEGER NOT NULL,
    pending_days INTEGER NOT NULL DEFAULT 0
);

-- +goose Down
DROP TABLE project_visits;
