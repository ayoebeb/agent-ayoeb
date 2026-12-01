-- +goose Up
-- Removing a finished session's temp folder is off until the user turns it on;
-- off, the daemon only logs what it would remove.
ALTER TABLE app_settings ADD COLUMN session_temp_auto_clean INTEGER NOT NULL DEFAULT 0 CHECK (session_temp_auto_clean IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN session_temp_auto_clean;
