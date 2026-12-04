-- Fixed events (cybond-specs#9): add `fixed` to `events` and `event_series`.
--
-- ADDITIVE ONLY. `fixed` replaces the UI-only `events.locked` flag, so the
-- schema no longer declares `locked` and drizzle-kit also generated
-- `ALTER TABLE "events" DROP COLUMN "locked"`; that one line was deleted from
-- this file by hand ("create column" was chosen over a rename, so the new
-- column starts false everywhere; no backfill). The `locked` drop waits for the
-- hand-written cleanup migration, together with the `plan` drop, so the code
-- deployed before this release (which still reads `locked`) keeps working once
-- this one is applied. The snapshot already omits `locked`.
ALTER TABLE "event_series" ADD COLUMN "fixed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "fixed" boolean DEFAULT false NOT NULL;
