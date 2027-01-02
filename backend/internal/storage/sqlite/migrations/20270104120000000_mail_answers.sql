-- +goose Up
-- Answers that no phone could be told about. They are what the one card on the Stand
-- is built from, so a restart does not lose the count. Sender name only when the owner
-- allows it; never the subject or the text.
CREATE TABLE mail_answers (
    account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    thread_id  TEXT NOT NULL,
    who        TEXT NOT NULL DEFAULT '',
    at_ms      INTEGER NOT NULL,
    PRIMARY KEY (account_id, message_id)
);
CREATE INDEX mail_answers_thread ON mail_answers(account_id, thread_id);

-- +goose Down
DROP TABLE mail_answers;
