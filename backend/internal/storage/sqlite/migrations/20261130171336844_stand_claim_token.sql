-- +goose Up
-- claim_token names the one send that holds an item's answer. Only it accepts the
-- claim (the card closes) or releases it (nothing was sent), so a slow or failed
-- send never touches a later claim. unconfirmed is set from the claim until the
-- send path accepts it.
ALTER TABLE stand_items ADD COLUMN claim_token TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE stand_items DROP COLUMN claim_token;
