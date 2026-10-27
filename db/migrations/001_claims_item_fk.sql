-- Adds the claims -> items foreign key to a database created before it was
-- part of db/schema.sql.
--
-- Not applied by `npm run db:init`: that script only runs the CREATE TABLE
-- statements in db/schema.sql, and those are skipped once the table exists.
-- Run this by hand, once, per existing database:
--
--   mysql -h $DB_HOST -P $DB_PORT -u $DB_USER -p $DB_NAME --     < db/migrations/001_claims_item_fk.sql
--
-- Requires TiDB v6.6 or later. New databases get the constraint from
-- db/schema.sql and do not need this file.

-- Any claim pointing at an item that no longer exists would block the ALTER,
-- and is unusable data regardless: nothing records what it was about.
DELETE FROM claims WHERE item_id NOT IN (SELECT id FROM items);

ALTER TABLE claims
    ADD CONSTRAINT fk_claims_item
    FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE CASCADE;
