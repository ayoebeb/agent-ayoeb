-- +goose Up
-- revision names one write of an item: every replacement gets a new one, so an
-- answer to an earlier version can neither claim nor reopen a later one.
-- asked_by is the orchestrator whose open `ao notify-user --waiting` question
-- this item is the card of; empty otherwise. Answering that item, and only
-- that item, answers the question.
ALTER TABLE stand_items ADD COLUMN revision TEXT NOT NULL DEFAULT '';
ALTER TABLE stand_items ADD COLUMN asked_by TEXT NOT NULL DEFAULT '';
UPDATE stand_items SET revision = lower(hex(randomblob(16)));

-- +goose Down
ALTER TABLE stand_items DROP COLUMN asked_by;
ALTER TABLE stand_items DROP COLUMN revision;
