-- name: GetStandItem :one
SELECT * FROM stand_items WHERE project_id = ? AND item_id = ?;

-- Setting an item again replaces it and reopens it: an updated item is a new
-- state the owner has not answered. The creation time is kept.
-- name: UpsertStandItem :one
INSERT INTO stand_items (
    project_id, item_id, session_id, grp, title, detail, who, link,
    options, command, confirm, created_at, updated_at, revision
) VALUES (
    sqlc.arg(project_id), sqlc.arg(item_id), sqlc.arg(session_id), sqlc.arg(grp),
    sqlc.arg(title), sqlc.arg(detail), sqlc.arg(who), sqlc.arg(link),
    sqlc.arg(options), sqlc.arg(command), sqlc.arg(confirm),
    sqlc.arg(created_at), sqlc.arg(updated_at), sqlc.arg(revision)
)
ON CONFLICT (project_id, item_id) DO UPDATE SET
    session_id = excluded.session_id,
    grp = excluded.grp,
    title = excluded.title,
    detail = excluded.detail,
    who = excluded.who,
    link = excluded.link,
    options = excluded.options,
    command = excluded.command,
    confirm = excluded.confirm,
    answer = '',
    answered_at = NULL,
    unconfirmed = 0,
    updated_at = excluded.updated_at,
    revision = excluded.revision
RETURNING *;

-- name: SetStandItemOwner :exec
UPDATE stand_items SET session_id = ? WHERE project_id = ? AND item_id = ? AND revision = ?;

-- name: DeleteStandItem :execrows
DELETE FROM stand_items WHERE project_id = ? AND item_id = ?;

-- Claims one unanswered version of an item for one answer, so a double click or
-- a second window cannot send two, and an answer to an item that was replaced in
-- the meantime claims nothing.
-- name: AnswerStandItem :one
UPDATE stand_items
SET answer = sqlc.arg(answer), answered_at = sqlc.arg(answered_at)
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answered_at IS NULL
RETURNING *;

-- Takes back a claim whose message could not be delivered: only that claim of
-- that version, never one made on a replacement.
-- name: ReopenStandItem :exec
UPDATE stand_items SET answer = '', answered_at = NULL, unconfirmed = 0
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answer = sqlc.arg(answer)
  AND answered_at IS NOT NULL;

-- Keeps that claim and says its delivery is not known.
-- name: MarkStandItemUnconfirmed :exec
UPDATE stand_items SET unconfirmed = 1
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answer = sqlc.arg(answer)
  AND answered_at IS NOT NULL;

-- The agent reported the typed answer as its prompt: it arrived.
-- name: ConfirmStandItem :exec
UPDATE stand_items SET unconfirmed = 0
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answer = sqlc.arg(answer)
  AND answered_at IS NOT NULL;

-- Removes one expired version; an item set again meanwhile has another
-- revision and is left alone.
-- name: DeleteExpiredStandItem :execrows
DELETE FROM stand_items
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answered_at IS NOT NULL
  AND unconfirmed = 0;

-- name: SetStandItemAskedBy :exec
UPDATE stand_items
SET asked_by = sqlc.arg(asked_by), asked_id = sqlc.arg(asked_id), asked_question = sqlc.arg(asked_question),
    revision = sqlc.arg(revision)
WHERE project_id = sqlc.arg(project_id) AND item_id = sqlc.arg(item_id);

-- name: ClearStandItemsAskedBy :exec
UPDATE stand_items SET asked_by = '', asked_id = '', asked_question = '' WHERE asked_by = ?;

-- Removes the card of a question that is no longer open. A card the owner
-- answered from the screen stays until it expires, so they see their answer.
-- name: DeleteUnansweredStandItemOfSession :execrows
DELETE FROM stand_items
WHERE session_id = ? AND item_id = ? AND answered_at IS NULL;

-- name: ListStandItems :many
SELECT * FROM stand_items ORDER BY created_at, project_id, item_id;
