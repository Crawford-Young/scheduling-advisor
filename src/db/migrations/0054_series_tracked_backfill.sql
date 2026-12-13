-- Data-only (#798): series become tracked by default. Every series the person
-- made becomes tracked; one the Google import made, which it inserts untracked
-- on purpose, stays as it is. A series is the import's when a
-- google_event_links row targets it (any kind, any state), or when one of its
-- rows (any status) is a link's event: an override or an RDATE row keeps its
-- link, and the series id, after a disconnect with "remove" or a master that
-- turned fallback or one-off deleted or rewrote the master's link. An ended
-- import whose rows were all generated keeps no marker (docs/agents/
-- database-and-migrations.md). The series update stamps `updated_at` as
-- SERIES_STAMP does (src/server/series-stamp.ts), so a sweep that read the
-- series before it writes nothing; it skips a tracked series, so a re-run
-- changes nothing, the stamp included. The two statements are independent, so
-- either order gives the same rows and a partial apply is fixed by applying
-- again.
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
  );--> statement-breakpoint
-- The same series' pending occurrences follow, by the same two markers.
-- Completed rows, rows of an imported series and one-off events (no series)
-- keep their flag; only `tracked` is written.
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
  );
