-- +goose Up
-- Lets the assistant understand mail (off by default). A mail that passed the
-- filter (no codes, no bank mail) waits here with sender, subject and the first
-- lines Gmail gives as a snippet until one short run reads them. After the run
-- the snippet is cleared; the category and the model's one line stay for a few
-- days, apart from the Stand. Wiping the mail removes all of it.
ALTER TABLE mail_settings ADD COLUMN understand_mail INTEGER NOT NULL DEFAULT 0;

CREATE TABLE mail_understood (
    account_id  TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    message_id  TEXT NOT NULL,
    sender      TEXT NOT NULL,
    subject     TEXT NOT NULL,
    snippet     TEXT NOT NULL DEFAULT '',
    received_at TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT '',
    summary     TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (account_id, message_id)
);

-- +goose Down
DROP TABLE mail_understood;
ALTER TABLE mail_settings DROP COLUMN understand_mail;
