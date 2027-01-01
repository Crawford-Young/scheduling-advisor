-- Where a session and its series came from (cybond-specs#91): which Google series
-- a session stands for and its Google day, kept on the rows so that it outlives
-- the link. All four columns are null on a row that names nothing, which means
-- not from an import. Apply before the code that names them
-- (docs/agents/database-and-migrations.md).
--
-- No row count was taken first: there are few accounts. What covers it is the
-- lock timeout in each statement, and that each can run again: a fill writes only
-- rows whose mark is still null. The code live now goes on writing rows without
-- marks until the new code is out, so the same fills run once more after that
-- deploy, as migration 0073.
--
-- The ALTERs take ACCESS EXCLUSIVE on their table, briefly (nullable, no default,
-- no rewrite). A fill takes ROW EXCLUSIVE on the one table it writes, and holds
-- the rows it writes until it ends. Rather than queue behind a long transaction
-- and hold up reads and saves, each gives up after five seconds.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	ALTER TABLE "event_series"
		ADD COLUMN IF NOT EXISTS "import_from" jsonb,
		ADD COLUMN IF NOT EXISTS "import_skips" text[];
END $$;--> statement-breakpoint
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	ALTER TABLE "events"
		ADD COLUMN IF NOT EXISTS "import_keys" text[],
		ADD COLUMN IF NOT EXISTS "import_day" date;
END $$;--> statement-breakpoint
-- The fills start here: 0073 repeats every line from this one down, word for word.
--
-- A key is Google's id less any `_R<date>` ending, which "this and following" adds
-- to each later part (`partOf`, src/server/google-import/merge-links.ts). A day is
-- read in the zone of the series, UTC when it has none, and in no other: a guess
-- near midnight gives the day beside it. It stays null where no series here tells
-- the zone, or where that is not a name Postgres knows, which would otherwise fail
-- the whole fill.
--
-- Fill A: a series its Google link still names.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	UPDATE "event_series" s
	SET "import_from" = jsonb_build_array(jsonb_build_object(
		'key', regexp_replace(l."google_event_id", '(_R[0-9]{8}(T[0-9]{6}Z?)?)+$', '')
	))
	FROM "google_event_links" l
	WHERE l."kind" = 'series' AND l."series_id" = s."id" AND l."user_id" = s."user_id"
		AND s."import_from" IS NULL;
END $$;--> statement-breakpoint
-- Fill B: a series imported once whose link is gone. Which Google series is not known.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	UPDATE "event_series" SET "import_from" = '[]'::jsonb
	WHERE "was_imported" AND "import_from" IS NULL;
END $$;--> statement-breakpoint
-- Fill C: a session with a link of its own: a one-off event, or one occurrence. An
-- occurrence of a series here gets the day of the start Google first gave it. The
-- day stays null for a one-off event, which can be a part of a series in another
-- zone than the calendar's, for an occurrence of a series Cybond cannot repeat
-- (`instance`), whose zone is not stored, and where the series' link is gone.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	UPDATE "events" e
	SET "import_keys" = ARRAY[d."key"],
		"import_day" = CASE WHEN d."zone" IN (SELECT name FROM pg_timezone_names)
			THEN (d."original_start_at" AT TIME ZONE d."zone")::date END
	FROM (
		SELECT l."event_id", l."user_id", l."original_start_at",
			regexp_replace(
				coalesce(l."recurring_event_id", l."google_event_id"),
				'(_R[0-9]{8}(T[0-9]{6}Z?)?)+$', ''
			) AS "key",
			CASE WHEN l."kind" = 'override' AND m."id" IS NOT NULL
				THEN coalesce(m."time_zone", 'UTC') END AS "zone"
		FROM "google_event_links" l
		LEFT JOIN "google_event_links" ml ON ml."user_id" = l."user_id"
			AND ml."calendar_id" = l."calendar_id" AND ml."google_event_id" = l."recurring_event_id"
		LEFT JOIN "event_series" m ON m."id" = ml."series_id" AND m."user_id" = l."user_id"
	) d
	WHERE d."event_id" = e."id" AND d."user_id" = e."user_id" AND e."import_keys" IS NULL;
END $$;--> statement-breakpoint
-- Fill D: the other sessions of a series marked above. Never those of a series a
-- merge made, which can be the person's own ("Add to series" also keeps a record,
-- and makes no series). `import_offset_min` is how far "All in series" moved the
-- series since Google last wrote it: `days` is what that carried over midnight. A
-- session still at Google's own time was not moved with it, so it keeps its day.
-- Where the row doesn't settle which of the two it is, the day stays null.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	UPDATE "events" e SET "import_keys" = d."keys", "import_day" = d."day"
	FROM (
		SELECT o."id",
			ARRAY(SELECT x->>'key' FROM jsonb_array_elements(s."import_from") x) AS "keys",
			CASE
				WHEN s."import_from" = '[]'::jsonb THEN NULL
				WHEN s."import_offset_min" <> 0 AND w."first" <> s."start_minutes" THEN NULL
				WHEN t."now" AND (g."days" = 0 OR NOT t."google") THEN w."stood"::date + g."days"
				WHEN t."google" AND NOT t."now" THEN w."stood"::date
			END AS "day"
		FROM "events" o
		JOIN "event_series" s ON s."id" = o."series_id" AND s."user_id" = o."user_id"
		CROSS JOIN LATERAL (
			SELECT CASE WHEN coalesce(s."time_zone", 'UTC') IN (SELECT name FROM pg_timezone_names)
				THEN coalesce(s."time_zone", 'UTC') END AS "zone"
		) z
		CROSS JOIN LATERAL (
			SELECT coalesce(o."moved_from_at", o."start_at") AT TIME ZONE z."zone" AS "stood",
				extract(hour FROM s."starts_at" AT TIME ZONE z."zone") * 60
					+ extract(minute FROM s."starts_at" AT TIME ZONE z."zone") AS "first"
		) w
		CROSS JOIN LATERAL (
			SELECT floor((s."start_minutes" - s."import_offset_min") / 1440.0)::int AS "days",
				((s."start_minutes" - s."import_offset_min") % 1440 + 1440) % 1440 AS "minutes",
				extract(hour FROM w."stood") * 60 + extract(minute FROM w."stood") AS "at",
				extract(dow FROM w."stood")::int AS "dow"
		) g
		-- Whether it stands where the rule does now, and where Google's own rule did.
		CROSS JOIN LATERAL (
			SELECT g."at" = s."start_minutes"
					AND (s."freq" <> 'weekly' OR s."weekdays" @> to_jsonb(g."dow")) AS "now",
				g."at" = g."minutes" AND (s."freq" <> 'weekly'
					OR s."weekdays" @> to_jsonb(((g."dow" - g."days") % 7 + 7) % 7)) AS "google"
		) t
		WHERE s."import_from" IS NOT NULL AND o."import_keys" IS NULL
			AND NOT EXISTS (SELECT 1 FROM "series_merges" r
				WHERE r."target_series_id" = s."id" AND r."target_created")
	) d
	WHERE d."id" = e."id" AND e."import_keys" IS NULL;
END $$;
