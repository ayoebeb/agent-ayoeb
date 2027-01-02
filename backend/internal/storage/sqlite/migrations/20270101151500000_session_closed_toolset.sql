-- +goose Up
-- The session was created with the closed toolset (the personal assistant's chat).
-- It is written in the same insert that creates the session and never updated, so
-- what a chat may use never depends on a cache, a flag or its name.
ALTER TABLE sessions ADD COLUMN closed_toolset INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE sessions DROP COLUMN closed_toolset;
