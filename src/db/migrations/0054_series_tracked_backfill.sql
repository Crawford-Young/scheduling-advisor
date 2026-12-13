-- Data-only (#798): series become tracked by default. Every series the person
-- made becomes tracked; one the Google import made, which it inserts untracked
-- on purpose, stays as it is. A series is the import's when a
-- google_event_links row targets it (any kind, any state), or when one of its
-- rows (any status) is a link's event: an override or an RDATE row keeps its
-- link, and the series id, after a disconnect with "remove" or a master that
-- turned fallback or one-off deleted or rewrote the master's link. A series
-- with no exceptions keeps neither marker after those paths, but each of them
-- ends it first, so an ENDED series with no marker stays untracked too when its
-- owner has a google_import_calendars row (any state; the app never deletes
-- one). The cost: a series the person made, ended, of a person with any
-- google_import_calendars row (which exists once they refresh the import
-- calendar list) stays untracked; it generates nothing more
-- (docs/agents/database-and-migrations.md). A null `until` (an open series)
-- never compares true. The series update stamps `updated_at` as SERIES_STAMP
-- does (src/server/series-stamp.ts), so a sweep that read the series before it
-- writes nothing; it skips a tracked series, so a re-run changes nothing, the
-- stamp included. On a still database either order gives the same rows, but
-- with the old code live only this order is safe: series first, so a row the
-- old code generates in between copies the tracked flag. A partial apply is
-- fixed by applying again.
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
  );--> statement-breakpoint
-- The same series' pending occurrences follow, by the same three rules.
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
  )
  AND NOT EXISTS (
    SELECT 1 FROM "event_series" s
    JOIN "google_import_calendars" c ON c."user_id" = s."user_id"
    WHERE s."id" = "events"."series_id"
      AND s."until" <= now()
  );
