-- Cleanup for cybond-specs#7 and #9: drop the columns the code stopped reading.
-- `plan` was replaced by `details` (0029); `events.locked` was replaced by `fixed` (0031).
-- The drizzle snapshots already lack these columns (they were removed from the schema in
-- those waves), so drizzle-kit cannot emit this; it is a hand-written custom migration.
-- Apply ONLY after the code from #102, #105 and the fixed-events PR is live: that code no
-- longer declares these columns, while older code still selects them.
-- IF EXISTS on every drop, so a re-run is a no-op (neon-http has no transactions).
ALTER TABLE "events" DROP COLUMN IF EXISTS "plan";--> statement-breakpoint
ALTER TABLE "event_series" DROP COLUMN IF EXISTS "plan";--> statement-breakpoint
ALTER TABLE "events" DROP COLUMN IF EXISTS "locked";
