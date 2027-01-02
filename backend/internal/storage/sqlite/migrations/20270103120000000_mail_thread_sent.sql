-- +goose Up
-- The moment of the owner's latest mail in a thread, in milliseconds. Only mail
-- that arrives after it is an answer. Rows from before this column keep 0: every
-- mail in them counts, as it did.
ALTER TABLE mail_threads ADD COLUMN sent_ms INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE mail_threads DROP COLUMN sent_ms;
