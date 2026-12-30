-- The index for moved sessions, and a column that says a series was imported
-- (cybond-specs#66). Additive only: no row is written, and every stored series
-- reads false. Apply before the code that names the column
-- (docs/agents/database-and-migrations.md).
--
-- Locks: the column takes ACCESS EXCLUSIVE on event_series, briefly (a constant
-- default, no rewrite). CREATE INDEX blocks writes to events while it builds,
-- never reads. Rather than queue behind a long transaction and hold up saves,
-- each gives up after five seconds of waiting. They are two statements so that
-- neither table waits for the other.
--
-- Idempotent: the neon-http migrator has no transactions, so a failure can leave
-- only the first applied; a re-run adds the second.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	ALTER TABLE "event_series" ADD COLUMN IF NOT EXISTS "was_imported" boolean DEFAULT false NOT NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	CREATE INDEX IF NOT EXISTS "events_user_moved_from_idx" ON "events" USING btree ("user_id","moved_from_at") WHERE "events"."moved_from_at" is not null;
END $$;
