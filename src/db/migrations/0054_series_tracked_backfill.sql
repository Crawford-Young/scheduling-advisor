-- Data-only (#798): series become tracked by default, and a habit's streak
-- counts only completed rows that are tracked. Three updates, in this order.
--
-- 1. Completed rows of a series ALREADY tracked become tracked, imported
-- series included. A row generated before its series' tracking was switched on
-- stayed untracked and counted in the streak once completed; without this step
-- it would drop out of an existing streak. It runs first, so it reads the
-- tracked flags as they stood before this migration: the completed rows of a
-- series step 2 tracks keep their flag, as they were not done as a habit.
--
-- 2. Every series the person made becomes tracked; one the Google import
-- made, which it inserts untracked on purpose, stays as it is. A series is the
-- import's when a google_event_links row targets it (any kind, any state), or
-- when one of its rows (any status) is a link's event: an override or an RDATE
-- row keeps its link, and the series id, after a disconnect with "remove" or a
-- master that turned fallback or one-off deleted or rewrote the master's link.
-- A series with no exceptions keeps neither marker after those paths, but each
-- of them ends it first, so an ENDED series with no marker stays untracked too
-- when its owner has a google_import_calendars row (any state; the app never
-- deletes one). The cost: a series the person made, ended, of a person with
-- any google_import_calendars row (which exists once they refresh the import
-- calendar list) stays untracked; it generates nothing more
-- (docs/agents/database-and-migrations.md). A null `until` (an open series)
-- never compares true. The update stamps `updated_at` as SERIES_STAMP does
-- (src/server/series-stamp.ts), so a sweep that read the series before it
-- writes nothing.
--
-- 3. The same series' pending occurrences follow, by the same three rules.
-- Completed rows of a series step 2 tracks, rows of an imported series and
-- one-off events (no series) keep their flag; only `tracked` is written.
-- Series before rows: with the old code live, a row it generates after step 2
-- copies the tracked flag.
--
-- ONE statement on purpose, like 0052: the neon-http migrator has no
-- transactions, and a single DO block commits all or nothing, so a partial
-- apply cannot happen. NEVER RE-RUN IT: a second run would find the series
-- step 2 tracked already tracked, and step 1 would track their past completed
-- rows, handing them streak weeks done while they were untracked. If it
-- applied but its row was not recorded, insert its drizzle.__drizzle_migrations
-- row by hand (its hash and `when`, README "If an apply fails part-way"); do
-- not apply it again.
DO $$
BEGIN
UPDATE "events" SET "tracked" = true
WHERE "tracked" = false
  AND "status" = 'completed'
  AND EXISTS (
    SELECT 1 FROM "event_series" s
    WHERE s."id" = "events"."series_id"
      AND s."tracked" = true
  );

UPDATE "event_series"
SET "tracked" = true,
  "updated_at" = greatest(now() at time zone 'utc', "updated_at" + interval '1 millisecond')
WHERE "tracked" = false
  AND NOT EXISTS (
    SELECT 1 FROM "google_event_links" l WHERE l."series_id" = "event_series"."id"
  )
  AND NOT EXISTS (
    SELECT 1 FROM "events" e
    JOIN "google_event_links" l ON l."event_id" = e."id"
    WHERE e."series_id" = "event_series"."id"
  )
  AND NOT EXISTS (
    SELECT 1 FROM "google_import_calendars" c
    WHERE c."user_id" = "event_series"."user_id"
      AND "event_series"."until" <= now()
  );

UPDATE "events" SET "tracked" = true
WHERE "tracked" = false
  AND "status" = 'pending'
  AND "series_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "google_event_links" l WHERE l."series_id" = "events"."series_id"
  )
  AND NOT EXISTS (
    SELECT 1 FROM "events" e
    JOIN "google_event_links" l ON l."event_id" = e."id"
    WHERE e."series_id" = "events"."series_id"
  )
  AND NOT EXISTS (
    SELECT 1 FROM "event_series" s
    JOIN "google_import_calendars" c ON c."user_id" = s."user_id"
    WHERE s."id" = "events"."series_id"
      AND s."until" <= now()
  );
END $$;
