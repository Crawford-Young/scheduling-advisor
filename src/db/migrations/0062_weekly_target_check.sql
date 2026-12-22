-- #208: event_series.weekly_target and events.weekly_target hold the range the
-- write schema allows (MIN_WEEKLY_TARGET 1 to MAX_WEEKLY_TARGET 50,
-- src/lib/schemas/tracking.ts) or NULL, which every app write path already
-- keeps to (docs/agents/database-and-migrations.md).
--
-- NOT VALID: rows already stored are not scanned, so this applies whatever an
-- existing row holds; every row inserted or updated from now on is checked. A
-- stored row outside the range keeps its value, and any later UPDATE of that
-- row fails until its weekly_target is brought into the range, as does any
-- multi-row UPDATE touching it and, for a series, every generated occurrence
-- INSERT (generation copies the series' value). No VALIDATE
-- here: validating is a later migration's step, once the stored values are
-- known to be in range.
--
-- Lock: ADD CONSTRAINT takes ACCESS EXCLUSIVE on each table, briefly: with NOT
-- VALID it is a catalog change with no scan. One statement (the neon-http
-- migrator has no transactions): both CHECKs land, or neither does, and both
-- locks are held until the block commits.
--
-- Idempotent: each CHECK is added only when pg_constraint has no constraint of
-- its name on its table, so a re-run changes nothing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'event_series_weekly_target_range' AND conrelid = '"event_series"'::regclass) THEN
    ALTER TABLE "event_series" ADD CONSTRAINT "event_series_weekly_target_range" CHECK ("event_series"."weekly_target" BETWEEN 1 AND 50) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_weekly_target_range' AND conrelid = '"events"'::regclass) THEN
    ALTER TABLE "events" ADD CONSTRAINT "events_weekly_target_range" CHECK ("events"."weekly_target" BETWEEN 1 AND 50) NOT VALID;
  END IF;
END $$;
