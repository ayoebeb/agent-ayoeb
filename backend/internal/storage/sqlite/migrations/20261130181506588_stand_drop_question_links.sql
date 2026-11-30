-- +goose Up
-- An answer no longer touches a notify-user question, so no card needs to know
-- which question it is about.
ALTER TABLE stand_items DROP COLUMN asked_question;
ALTER TABLE stand_items DROP COLUMN asked_id;
ALTER TABLE stand_items DROP COLUMN asked_by;

-- +goose Down
ALTER TABLE stand_items ADD COLUMN asked_by TEXT NOT NULL DEFAULT '';
ALTER TABLE stand_items ADD COLUMN asked_id TEXT NOT NULL DEFAULT '';
ALTER TABLE stand_items ADD COLUMN asked_question TEXT NOT NULL DEFAULT '';
