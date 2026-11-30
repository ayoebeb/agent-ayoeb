-- A card closes in two ways only: the user's answer, claimed for one exact
-- revision and accepted by the send path, or its orchestrator updating or
-- removing it. Every statement below that changes or removes a card names the
-- revision it acts on.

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
    claim_token = '',
    updated_at = excluded.updated_at,
    revision = excluded.revision
RETURNING *;

-- name: SetStandItemOwner :exec
UPDATE stand_items SET session_id = ? WHERE project_id = ? AND item_id = ? AND revision = ?;

-- name: DeleteStandItem :execrows
DELETE FROM stand_items WHERE project_id = ? AND item_id = ? AND revision = ?;

-- Claims one unanswered version for one send. The claim is unconfirmed until the
-- send path accepts it, and only its token can accept or release it.
-- name: ClaimStandItem :one
UPDATE stand_items
SET answer = sqlc.arg(answer), answered_at = sqlc.arg(answered_at),
    claim_token = sqlc.arg(claim_token), unconfirmed = 1
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answered_at IS NULL
RETURNING *;

-- The send path accepted the answer: the card is closed.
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

-- Removes one version that was answered and accepted long ago.
-- name: DeleteExpiredStandItem :execrows
DELETE FROM stand_items
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(revision)
  AND answered_at IS NOT NULL
  AND unconfirmed = 0;

-- A question is linked only to the version that was checked, and only while the
-- owner can still answer it: never onto a claimed or replaced card.
-- name: LinkStandItemQuestion :execrows
UPDATE stand_items
SET asked_by = sqlc.arg(asked_by), asked_id = sqlc.arg(asked_id), asked_question = sqlc.arg(asked_question),
    revision = sqlc.arg(revision)
WHERE project_id = sqlc.arg(project_id)
  AND item_id = sqlc.arg(item_id)
  AND revision = sqlc.arg(expected_revision)
  AND grp = 'you'
  AND answered_at IS NULL;

-- name: UnlinkStandItemQuestion :exec
UPDATE stand_items
SET asked_by = '', asked_id = '', asked_question = ''
WHERE project_id = sqlc.arg(project_id) AND item_id = sqlc.arg(item_id) AND revision = sqlc.arg(revision);

-- The session's question closed: its card stays, no longer carrying it.
-- name: ClearStandItemsAskedBy :exec
UPDATE stand_items SET asked_by = '', asked_id = '', asked_question = '' WHERE asked_by = ?;

-- name: ListStandItems :many
SELECT * FROM stand_items ORDER BY created_at, project_id, item_id;
