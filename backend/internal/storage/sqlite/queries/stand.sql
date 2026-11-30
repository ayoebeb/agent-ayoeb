-- name: GetStandItem :one
SELECT * FROM stand_items WHERE project_id = ? AND item_id = ?;

-- Setting an item again replaces it and reopens it: an updated item is a new
-- state the owner has not answered. The creation time is kept.
-- name: UpsertStandItem :one
INSERT INTO stand_items (
    project_id, item_id, session_id, grp, title, detail, who, link,
    options, command, confirm, created_at, updated_at
) VALUES (
    sqlc.arg(project_id), sqlc.arg(item_id), sqlc.arg(session_id), sqlc.arg(grp),
    sqlc.arg(title), sqlc.arg(detail), sqlc.arg(who), sqlc.arg(link),
    sqlc.arg(options), sqlc.arg(command), sqlc.arg(confirm),
    sqlc.arg(created_at), sqlc.arg(updated_at)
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
    updated_at = excluded.updated_at
RETURNING *;

-- name: SetStandItemOwner :exec
UPDATE stand_items SET session_id = ? WHERE project_id = ? AND item_id = ?;

-- name: DeleteStandItem :execrows
DELETE FROM stand_items WHERE project_id = ? AND item_id = ?;

-- Claims an unanswered item for one answer, so a double click or a second
-- window cannot send two.
-- name: AnswerStandItem :execrows
UPDATE stand_items
SET answer = sqlc.arg(answer), answered_at = sqlc.arg(answered_at)
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND answered_at IS NULL;

-- Takes back a claim whose message could not be delivered.
-- name: ReopenStandItem :exec
UPDATE stand_items SET answer = '', answered_at = NULL
WHERE project_id = ? AND item_id = ?;

-- Removes the card of a question that is no longer open. A card the owner
-- answered from the screen stays until it expires, so they see their answer.
-- name: DeleteUnansweredStandItemOfSession :execrows
DELETE FROM stand_items
WHERE session_id = ? AND item_id = ? AND answered_at IS NULL;

-- name: ListStandItems :many
SELECT * FROM stand_items ORDER BY created_at, project_id, item_id;

-- name: CountStandItemsForProject :one
SELECT COUNT(*) FROM stand_items WHERE project_id = ?;
