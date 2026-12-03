-- Typed detail blocks: add `details` to `events` and `event_series`.
--
-- ADDITIVE ONLY. drizzle-kit also generated `DROP COLUMN "plan"` on both
-- tables, because the schema no longer declares `plan`; those two lines were
-- deleted from this file by hand. The `plan` drop is deferred to a later
-- migration, so the code deployed before this release (which still reads
-- `plan`) keeps working once this one is applied. The snapshot already omits
-- `plan`, so that later migration has to be written by hand.
--
-- Deploy order: apply this (after 0028) BEFORE promoting the code that reads
-- `details`. The old code ignores the new column; the new code selects it.
ALTER TABLE "event_series" ADD COLUMN "details" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "details" jsonb DEFAULT '[]'::jsonb NOT NULL;
