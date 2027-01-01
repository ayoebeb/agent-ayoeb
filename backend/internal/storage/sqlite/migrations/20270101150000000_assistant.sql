-- +goose Up
-- The personal assistant: one lasting chat per installation, off until the owner
-- turns it on. It has no project, so the cards it puts on the Stand cannot point
-- at a projects row. stand_items loses its foreign key to projects (same columns,
-- same order); the trigger below keeps the cascade the key gave. The assistant's
-- cards use the reserved project id '__assistant__'.
CREATE TABLE stand_items_next (
    project_id        TEXT NOT NULL,
    item_id           TEXT NOT NULL,
    session_id        TEXT NOT NULL,
    grp               TEXT NOT NULL CHECK (grp IN ('you', 'others')),
    title             TEXT NOT NULL,
    detail            TEXT NOT NULL DEFAULT '',
    who               TEXT NOT NULL DEFAULT '',
    link              TEXT NOT NULL DEFAULT '',
    options           TEXT NOT NULL DEFAULT '[]',
    command           TEXT NOT NULL DEFAULT '',
    confirm           INTEGER NOT NULL DEFAULT 0 CHECK (confirm IN (0, 1)),
    answer            TEXT NOT NULL DEFAULT '',
    answered_at       TIMESTAMP,
    created_at        TIMESTAMP NOT NULL,
    updated_at        TIMESTAMP NOT NULL,
    revision          TEXT NOT NULL DEFAULT '',
    unconfirmed       INTEGER NOT NULL DEFAULT 0 CHECK (unconfirmed IN (0, 1)),
    claim_token       TEXT NOT NULL DEFAULT '',
    source_session_id TEXT NOT NULL DEFAULT '',
    source_turn_id    TEXT NOT NULL DEFAULT '',
    category          TEXT NOT NULL DEFAULT '',
    due_date          TEXT NOT NULL DEFAULT '',
    kept_at           TIMESTAMP,
    PRIMARY KEY (project_id, item_id)
);

INSERT INTO stand_items_next (
    project_id, item_id, session_id, grp, title, detail, who, link, options, command,
    confirm, answer, answered_at, created_at, updated_at, revision, unconfirmed,
    claim_token, source_session_id, source_turn_id, category, due_date, kept_at
) SELECT
    project_id, item_id, session_id, grp, title, detail, who, link, options, command,
    confirm, answer, answered_at, created_at, updated_at, revision, unconfirmed,
    claim_token, source_session_id, source_turn_id, category, due_date, kept_at
FROM stand_items;

DROP TABLE stand_items;
ALTER TABLE stand_items_next RENAME TO stand_items;

-- +goose StatementBegin
CREATE TRIGGER stand_items_project_removed
AFTER DELETE ON projects
BEGIN
    DELETE FROM stand_items WHERE project_id = OLD.id;
END;
-- +goose StatementEnd

-- One row, id 1. session_id is the assistant's chat once it has been started.
CREATE TABLE assistant_settings (
    id            INTEGER PRIMARY KEY CHECK (id = 1),
    enabled       INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    memory_folder TEXT NOT NULL DEFAULT '',
    model         TEXT NOT NULL DEFAULT 'claude-sonnet-5-5',
    effort        TEXT NOT NULL DEFAULT '',
    daily_run_cap INTEGER NOT NULL DEFAULT 12,
    session_id    TEXT NOT NULL DEFAULT '',
    updated_at    TIMESTAMP NOT NULL
);

-- What the assistant remembers about the owner, in short lines the owner can
-- read and delete. The owner's own memory folder is not copied here.
CREATE TABLE assistant_notes (
    id         TEXT PRIMARY KEY,
    text       TEXT NOT NULL,
    source     TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL
);

-- A task the assistant wants to hand to a project's orchestrator. The exact text
-- is fixed when the card is put on the Stand and bound to that version of the
-- card (card_revision). It is sent only after the owner answered that version
-- with the yes option, and only once (sent_at).
CREATE TABLE assistant_handoffs (
    card_id       TEXT PRIMARY KEY,
    card_revision TEXT NOT NULL,
    project_id    TEXT NOT NULL,
    task          TEXT NOT NULL,
    yes_label     TEXT NOT NULL,
    created_at    TIMESTAMP NOT NULL,
    sent_at       TIMESTAMP
);

-- Runs of the assistant's model per local day, by reason. The daily cap and the
-- "use" the owner sees come from here.
CREATE TABLE assistant_runs (
    day    TEXT NOT NULL,
    reason TEXT NOT NULL,
    runs   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, reason)
);

-- +goose Down
DROP TABLE assistant_runs;
DROP TABLE assistant_handoffs;
DROP TABLE assistant_notes;
DROP TABLE assistant_settings;
DROP TRIGGER stand_items_project_removed;
