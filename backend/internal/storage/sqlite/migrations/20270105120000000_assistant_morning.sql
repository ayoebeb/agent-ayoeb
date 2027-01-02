-- +goose Up
-- The morning card of the personal assistant: built by plain code, no model. One
-- row: when it comes, how often ("Minder hiervan"), what already happened today, and
-- the old cards the weekly proposal showed.
CREATE TABLE assistant_morning (
    id            INTEGER PRIMARY KEY CHECK (id = 1),
    at_time       TEXT NOT NULL DEFAULT '08:00',
    level         INTEGER NOT NULL DEFAULT 0 CHECK (level IN (0, 1, 2)),
    last_day      TEXT NOT NULL DEFAULT '',
    weekly_day    TEXT NOT NULL DEFAULT '',
    notices_day   TEXT NOT NULL DEFAULT '',
    notices_count INTEGER NOT NULL DEFAULT 0,
    cleanup       TEXT NOT NULL DEFAULT '[]'
);

-- +goose Down
DROP TABLE assistant_morning;
