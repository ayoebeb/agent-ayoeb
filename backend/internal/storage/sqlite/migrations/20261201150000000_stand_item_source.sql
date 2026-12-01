-- +goose Up
-- Where a card was last written: the orchestrator session, and the chat turn that
-- was running then. The app opens that turn's answer to show the explanation
-- behind the card. updated_at is the time of the same write. Empty for cards from
-- before this, and the turn is empty for a terminal orchestrator.
ALTER TABLE stand_items ADD COLUMN source_session_id TEXT NOT NULL DEFAULT '';
ALTER TABLE stand_items ADD COLUMN source_turn_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE stand_items DROP COLUMN source_turn_id;
ALTER TABLE stand_items DROP COLUMN source_session_id;
