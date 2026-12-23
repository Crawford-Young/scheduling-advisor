-- cybond-specs#46: extra times a day on a series (event_series.slots, numbered
-- from 1) and the slot an occurrence was generated for (events.series_slot; 0 is
-- the series' own time). #337: the index the Connected apps activity read uses
-- (docs/agents/database-and-migrations.md).
--
-- No backfill: both defaults are constants, so the columns are catalog changes
-- that rewrite no row, and every stored series reads as [] and every stored
-- event as slot 0, which is what each one is.
--
-- Locks: ADD COLUMN and ADD CONSTRAINT take ACCESS EXCLUSIVE on their table,
-- briefly; the CHECK scans event_series once, and every row passes on the
-- column's default. CREATE INDEX (not CONCURRENTLY) blocks writes to
-- mcp_audit_log while it builds, never reads.
--
-- Idempotent: the columns and the index are IF NOT EXISTS, and the CHECK is added
-- only when pg_constraint has none of its name on the table. The neon-http
-- migrator has no transactions, so a failure can leave the first statements
-- applied; a re-run completes the rest and changes nothing already there.
ALTER TABLE "event_series" ADD COLUMN IF NOT EXISTS "slots" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "series_slot" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_audit_grant_created_idx" ON "mcp_audit_log" USING btree ("grant_id","created_at","id");--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'event_series_slots_array' AND conrelid = '"event_series"'::regclass) THEN
    ALTER TABLE "event_series" ADD CONSTRAINT "event_series_slots_array" CHECK (jsonb_typeof("event_series"."slots") = 'array');
  END IF;
END $$;
