-- +goose Up
-- The usage-limit watcher sweeps the failed turns every few seconds. Almost
-- every turn succeeded, so the sweep scanned the whole turn table to find the
-- few failed ones. This index holds only those (failed, still counted, not
-- promoted), so the sweep reads a handful of pages.
CREATE INDEX idx_conversation_turns_failed
    ON conversation_turns (completed_at)
    WHERE state = 'failed' AND rolled_back_at IS NULL AND promoted_to_turn_id IS NULL;

-- +goose Down
DROP INDEX idx_conversation_turns_failed;
