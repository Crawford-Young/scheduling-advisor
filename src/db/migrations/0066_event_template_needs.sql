-- cybond-specs#42: the gear an event template needs, a list of names. Additive
-- only, no backfill: a stored template reads as an empty list. Apply before the
-- code that names the column (docs/agents/database-and-migrations.md).
--
-- Lock: both statements take ACCESS EXCLUSIVE, briefly; the CHECK scans the
-- table once.
--
-- Idempotent: the neon-http migrator has no transactions, so a re-run after a
-- failure part way completes the rest.
ALTER TABLE "event_templates" ADD COLUMN IF NOT EXISTS "needs" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'event_templates_needs_array' AND conrelid = '"event_templates"'::regclass) THEN
    ALTER TABLE "event_templates" ADD CONSTRAINT "event_templates_needs_array" CHECK (jsonb_typeof("event_templates"."needs") = 'array');
  END IF;
END $$;
