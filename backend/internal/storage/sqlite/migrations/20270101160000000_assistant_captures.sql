-- +goose Up
-- Captures the owner sent to the assistant (a line or a photo from the phone or the
-- desktop). Only the id and the times are kept, not the text: the text lives in
-- the assistant's chat and cards. The id is chosen by the client, so a send that
-- is repeated after a lost answer is not delivered twice.
CREATE TABLE assistant_captures (
    id           TEXT PRIMARY KEY,
    source       TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    delivered_at TEXT
);

-- +goose Down
DROP TABLE assistant_captures;
