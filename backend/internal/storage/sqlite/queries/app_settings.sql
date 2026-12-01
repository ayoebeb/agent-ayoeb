-- Daemon-owned user preferences. One row, seeded by migration 0042, so a read
-- never has to handle absence.

-- name: GetAppSettings :one
SELECT * FROM app_settings WHERE id = 1;

-- name: SetDefaultSessionMode :exec
UPDATE app_settings SET default_session_mode = ?, updated_at = ? WHERE id = 1;

-- name: SetVersionRefresh :exec
UPDATE app_settings SET version_refresh = ?, updated_at = ? WHERE id = 1;

-- name: SetComputerUse :exec
UPDATE app_settings SET computer_use = ?, updated_at = ? WHERE id = 1;

-- name: SetLimitHistory :exec
UPDATE app_settings SET limit_history = ?, updated_at = ? WHERE id = 1;

-- name: GetLimitHistory :one
SELECT limit_history FROM app_settings WHERE id = 1;

-- name: SetSessionRetentionDays :exec
UPDATE app_settings SET session_retention_days = ?, updated_at = ? WHERE id = 1;

-- name: SetStorageLimits :exec
UPDATE app_settings
SET go_cache_limit_gb = ?,
    go_cache_auto_clean = ?,
    min_free_disk_gb = ?,
    session_temp_auto_clean = ?,
    daemon_log_rotation = ?,
    updated_at = ?
WHERE id = 1;

-- name: SetOrchestratorWaiting :exec
UPDATE app_settings
SET orchestrator_waiting_enabled = ?,
    orchestrator_waiting_renotify_minutes = ?,
    updated_at = ?
WHERE id = 1;

-- name: SetHarnessDefault :exec
UPDATE app_settings
SET harness_defaults = json_set(harness_defaults, sqlc.arg(harness_path), json(sqlc.arg(config))),
    updated_at = sqlc.arg(updated_at)
WHERE id = 1;

-- name: ResetHarnessDefault :exec
UPDATE app_settings
SET harness_defaults = json_remove(harness_defaults, sqlc.arg(harness_path)),
    updated_at = sqlc.arg(updated_at)
WHERE id = 1;
