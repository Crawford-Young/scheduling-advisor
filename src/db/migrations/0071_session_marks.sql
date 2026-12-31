-- Two marks on a session of a series (cybond-specs#57): whether a person chose
-- what it shares, and whether its series made it at a start where a moved session
-- stood. Both are null on every stored row, which means not known. No row is
-- written. Apply before the code that names the columns
-- (docs/agents/database-and-migrations.md).
--
-- One statement, so both columns land together or not at all. Safe to run again.
-- They take ACCESS EXCLUSIVE on events, briefly (nullable, no default, no
-- rewrite): rather than queue behind a long transaction and hold up reads and
-- saves, it gives up after five seconds.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	ALTER TABLE "events"
		ADD COLUMN IF NOT EXISTS "sharing_by_hand" boolean,
		ADD COLUMN IF NOT EXISTS "made_beside_moved" boolean;
END $$;
