-- +goose Up
-- asked_id names one declared question, so an answer resolves only the question
-- its card carried when the answer was claimed, never a later one. The question
-- text is kept so its card can be recreated when the item that carried it can no
-- longer be answered.
-- unconfirmed marks an answer that may or may not have reached the agent: it was
-- written to a terminal without the agent starting a turn. The claim is kept, so
-- it is not sent twice.
ALTER TABLE stand_items ADD COLUMN asked_id TEXT NOT NULL DEFAULT '';
ALTER TABLE stand_items ADD COLUMN asked_question TEXT NOT NULL DEFAULT '';
ALTER TABLE stand_items ADD COLUMN unconfirmed INTEGER NOT NULL DEFAULT 0 CHECK (unconfirmed IN (0, 1));
UPDATE stand_items SET asked_id = lower(hex(randomblob(16))), asked_question = title WHERE asked_by != '';

-- +goose Down
ALTER TABLE stand_items DROP COLUMN unconfirmed;
ALTER TABLE stand_items DROP COLUMN asked_question;
ALTER TABLE stand_items DROP COLUMN asked_id;
