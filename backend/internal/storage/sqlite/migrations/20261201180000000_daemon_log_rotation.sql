-- +goose Up
-- Rotating daemon.log drops old lines, so it is off until the user turns it on;
-- off, the desktop app only notes once a day what rotation would drop.
ALTER TABLE app_settings ADD COLUMN daemon_log_rotation INTEGER NOT NULL DEFAULT 0 CHECK (daemon_log_rotation IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN daemon_log_rotation;
