-- +goose Up
-- When the user last said a card is still needed. Kept apart from updated_at,
-- which is the time the card was written and locates its explanation in chat.
ALTER TABLE stand_items ADD COLUMN kept_at TIMESTAMP;

-- +goose Down
ALTER TABLE stand_items DROP COLUMN kept_at;
