-- +goose Up
-- The items of the Stand screen: what an orchestrator says waits on the owner
-- ('you') or runs / waits on someone else ('others'). Only what an agent states
-- is stored; live workers, reviews, PR state, usage-limit pauses and Autopilot
-- parked items are derived when the screen is read. The id is the
-- orchestrator's own slug, unique per project, so a replacement orchestrator
-- can update or remove what its predecessor put there.
CREATE TABLE stand_items (
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    item_id     TEXT NOT NULL,
    -- The orchestrator that last set the item; answers go to it.
    session_id  TEXT NOT NULL,
    grp         TEXT NOT NULL CHECK (grp IN ('you', 'others')),
    title       TEXT NOT NULL,
    detail      TEXT NOT NULL DEFAULT '',
    who         TEXT NOT NULL DEFAULT '',
    link        TEXT NOT NULL DEFAULT '',
    -- JSON array of {"label": "...", "recommended": true}.
    options     TEXT NOT NULL DEFAULT '[]',
    command     TEXT NOT NULL DEFAULT '',
    confirm     INTEGER NOT NULL DEFAULT 0 CHECK (confirm IN (0, 1)),
    -- What the owner answered; empty while unanswered.
    answer      TEXT NOT NULL DEFAULT '',
    answered_at TIMESTAMP,
    created_at  TIMESTAMP NOT NULL,
    updated_at  TIMESTAMP NOT NULL,
    PRIMARY KEY (project_id, item_id)
);

-- +goose Down
DROP TABLE stand_items;
