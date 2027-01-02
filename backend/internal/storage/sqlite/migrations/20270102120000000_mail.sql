-- +goose Up
-- Reading the owner's mail, read-only. The owner brings their own Google project;
-- the client secret and every sign-in are stored sealed (encrypted for this user on
-- this machine). No mail text is stored: only what the calm notice and the morning
-- card need (thread ids the owner started, ids already seen, sender and subject of
-- "Updates" mails for a few days).
CREATE TABLE mail_settings (
    id                   INTEGER PRIMARY KEY CHECK (id = 1),
    client_id            TEXT NOT NULL DEFAULT '',
    client_secret_sealed BLOB,
    notify_sender        INTEGER NOT NULL DEFAULT 1,
    updated_at           TEXT NOT NULL
);

CREATE TABLE mail_accounts (
    id             TEXT PRIMARY KEY,
    email          TEXT NOT NULL,
    refresh_sealed BLOB NOT NULL,
    history_id     TEXT NOT NULL DEFAULT '',
    status         TEXT NOT NULL DEFAULT 'ok',
    status_note    TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    checked_at     TEXT
);

-- Threads the owner started: a reply in one of them always counts.
CREATE TABLE mail_threads (
    account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    thread_id  TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (account_id, thread_id)
);

-- Mails already looked at, so a repeat or a resync never notifies twice.
CREATE TABLE mail_seen (
    account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    seen_at    TEXT NOT NULL,
    notified   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, message_id)
);

CREATE TABLE mail_kept (
    account_id  TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    message_id  TEXT NOT NULL,
    sender      TEXT NOT NULL,
    subject     TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (account_id, message_id)
);

-- +goose Down
DROP TABLE mail_kept;
DROP TABLE mail_seen;
DROP TABLE mail_threads;
DROP TABLE mail_accounts;
DROP TABLE mail_settings;
