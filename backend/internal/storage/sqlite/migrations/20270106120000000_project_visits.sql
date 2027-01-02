-- +goose Up
-- The last time the owner opened a project, so "where was I" can tell a return after a
-- few days from a glance. Nothing else is kept: no facts, no text.
CREATE TABLE project_visits (
    project_id TEXT PRIMARY KEY,
    visited_ms INTEGER NOT NULL
);

-- +goose Down
DROP TABLE project_visits;
