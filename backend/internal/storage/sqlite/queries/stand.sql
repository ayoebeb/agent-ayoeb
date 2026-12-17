-- Answering marks one revision answered and removes nothing. A card is removed
-- by its orchestrator, by the owner's Dismiss, or once its answer expired. Every
-- statement below that changes or removes a card names the revision it acts on.
-- name: GetStandItem :one
SELECT * FROM stand_items WHERE project_id = ? AND item_id = ?;

-- Setting an item again replaces it and reopens it: an updated item is a new
-- state the owner has not answered. The creation time is kept.
-- name: UpsertStandItem :one
INSERT INTO stand_items (
    project_id, item_id, session_id, grp, title, detail, who, link,
    options, command, confirm, category, due_date, created_at, updated_at, revision,
    source_session_id, source_turn_id
) VALUES (
    sqlc.arg(project_id), sqlc.arg(item_id), sqlc.arg(session_id), sqlc.arg(grp),
    sqlc.arg(title), sqlc.arg(detail), sqlc.arg(who), sqlc.arg(link),
    sqlc.arg(options), sqlc.arg(command), sqlc.arg(confirm),
    sqlc.arg(category), sqlc.arg(due_date),
    sqlc.arg(created_at), sqlc.arg(updated_at), sqlc.arg(revision),
    sqlc.arg(source_session_id), sqlc.arg(source_turn_id)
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
    category = excluded.category,
    due_date = excluded.due_date,
    answer = '',
    answered_at = NULL,
    unconfirmed = 0,
    claim_token = '',
    kept_at = NULL,
    updated_at = excluded.updated_at,
    revision = excluded.revision,
    source_session_id = excluded.source_session_id,
    source_turn_id = excluded.source_turn_id
RETURNING *;

-- The user says an open card is still needed: it counts as fresh again, and stays
-- the same version. updated_at stays the time the card was written, which is how
-- its explanation is found in chat.
-- name: TouchStandItem :execrows
UPDATE stand_items SET kept_at = sqlc.arg(kept_at)
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision);

-- Files one version under another section or due day. That is not new content:
-- the answer, the revision and the time it was written all stay.
-- name: SetStandItemFiling :one
UPDATE stand_items
SET category = sqlc.arg(category), due_date = sqlc.arg(due_date), session_id = sqlc.arg(session_id)
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
RETURNING *;

-- name: SetStandItemOwner :exec
UPDATE stand_items SET session_id = ? WHERE project_id = ? AND item_id = ? AND revision = ?;

-- name: DeleteStandItem :execrows
DELETE FROM stand_items WHERE project_id = ? AND item_id = ? AND revision = ?;

-- Marks one unanswered version answered for one send. It stays unconfirmed until
-- the send returns, and only its token can confirm or release it.
-- name: ClaimStandItem :one
UPDATE stand_items
SET answer = sqlc.arg(answer), answered_at = sqlc.arg(answered_at),
    claim_token = sqlc.arg(claim_token), unconfirmed = 1
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answered_at IS NULL
RETURNING *;

-- The send succeeded.
-- name: AcceptStandClaim :execrows
UPDATE stand_items SET unconfirmed = 0
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND claim_token = sqlc.arg(claim_token);

-- Nothing was sent: the card is open again.
-- name: ReleaseStandClaim :exec
UPDATE stand_items SET answer = '', answered_at = NULL, claim_token = '', unconfirmed = 0
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND claim_token = sqlc.arg(claim_token);
-- Removes one version that was answered long ago.
-- name: DeleteExpiredStandItem :execrows
DELETE FROM stand_items
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answered_at IS NOT NULL;
-- name: ListStandItems :many
SELECT * FROM stand_items ORDER BY created_at, project_id, item_id;
