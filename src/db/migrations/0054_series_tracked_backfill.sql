-- Data-only (#798): series are tracked by default now. Every series the person
-- made becomes tracked; one a google_event_links row targets came from the
-- Google import, which inserts untracked on purpose, and stays as it is.
-- Only `tracked` is written (no updated_at stamp), and a re-run changes
-- nothing. The two statements are independent, so either order gives the same
-- rows and a partial apply is fixed by applying again.
UPDATE "event_series" SET "tracked" = true
WHERE "tracked" = false
  AND NOT EXISTS (
    SELECT 1 FROM "google_event_links" l WHERE l."series_id" = "event_series"."id"
  );--> statement-breakpoint
-- The same series' pending occurrences follow. Completed rows, rows of an
-- imported series and one-off events (no series) keep their flag.
UPDATE "events" SET "tracked" = true
WHERE "tracked" = false
  AND "status" = 'pending'
  AND "series_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "google_event_links" l WHERE l."series_id" = "events"."series_id"
  );
