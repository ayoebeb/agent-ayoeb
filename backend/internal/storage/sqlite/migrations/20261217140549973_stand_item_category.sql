-- +goose Up
-- What an item asks of the user (decide, test, do, later, info) and, for one set
-- aside, the day it is due (YYYY-MM-DD). Both are empty for cards from before
-- this and for cards set without them; the app then derives a category.
ALTER TABLE stand_items ADD COLUMN category TEXT NOT NULL DEFAULT '';
ALTER TABLE stand_items ADD COLUMN due_date TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE stand_items DROP COLUMN due_date;
ALTER TABLE stand_items DROP COLUMN category;
