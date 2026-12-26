-- One statement on purpose: the migrator sends each statement on its own, so this
-- is what makes the table, the column and the first choices land together or not
-- at all. Safe to run again. Its foreign keys and the new column lock tables the
-- app writes: rather than queue behind a long transaction and hold up saves, it
-- gives up after five seconds.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	CREATE TABLE IF NOT EXISTS "session_sharing_choices" (
		"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
		"user_id" text NOT NULL,
		"series_id" uuid NOT NULL,
		"original_start_at" timestamp with time zone NOT NULL,
		"time_zone" text NOT NULL,
		"series_slot" smallint DEFAULT 0 NOT NULL,
		"on_rule" boolean NOT NULL,
		"visibility" text,
		"location_hidden" boolean DEFAULT false NOT NULL,
		"description_hidden" boolean DEFAULT false NOT NULL,
		"hidden_block_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
		"held_dates" jsonb DEFAULT '[]'::jsonb NOT NULL,
		"created_at" timestamp with time zone DEFAULT now() NOT NULL,
		"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
		CONSTRAINT "session_sharing_choices_visibility_valid" CHECK ("session_sharing_choices"."visibility" IN ('friends','busy','private')),
		CONSTRAINT "session_sharing_choices_hidden_block_ids_array" CHECK (jsonb_typeof("session_sharing_choices"."hidden_block_ids") = 'array'),
		CONSTRAINT "session_sharing_choices_held_dates_array" CHECK (jsonb_typeof("session_sharing_choices"."held_dates") = 'array'),
		CONSTRAINT "session_sharing_choices_part_chosen" CHECK ("session_sharing_choices"."visibility" IS NOT NULL OR "session_sharing_choices"."location_hidden" OR "session_sharing_choices"."description_hidden" OR "session_sharing_choices"."hidden_block_ids" <> '[]'::jsonb),
		CONSTRAINT "session_sharing_choices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
		CONSTRAINT "session_sharing_choices_series_id_event_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."event_series"("id") ON DELETE cascade ON UPDATE no action
	);
	CREATE UNIQUE INDEX IF NOT EXISTS "session_sharing_choices_session_unq" ON "session_sharing_choices" USING btree ("series_id","original_start_at","series_slot");
	CREATE INDEX IF NOT EXISTS "session_sharing_choices_user_id_idx" ON "session_sharing_choices" USING btree ("user_id");
	ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "moved_from_at" timestamp with time zone;
	-- The coming sessions of imported series that share less than their series, each
	-- by the parts it shares less of. A changed date that shares nothing at all is
	-- how an import writes it, so it is left out.
	WITH "sessions" AS (
		SELECT e."user_id", e."series_id", e."series_slot",
			coalesce(l."original_start_at", e."start_at") AS "original_start_at",
			coalesce(s."time_zone", 'UTC') AS "time_zone",
			l."kind",
			l."kind" = 'instance' OR l."etag" = 'rdate' AS "extra_date",
			CASE WHEN array_position(ARRAY['public','friends','busy','private'], e."visibility")
				> array_position(ARRAY['public','friends','busy','private'], s."visibility")
				THEN e."visibility" END AS "visibility",
			s."location_visible" AND NOT e."location_visible" AS "location_hidden",
			s."description_visible" AND NOT e."description_visible" AS "description_hidden",
			(SELECT coalesce(jsonb_agg(DISTINCT eb->'id'), '[]'::jsonb)
				FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s."details") = 'array' THEN s."details" ELSE '[]'::jsonb END) sb
				JOIN jsonb_array_elements(CASE WHEN jsonb_typeof(e."details") = 'array' THEN e."details" ELSE '[]'::jsonb END) eb
					ON eb->>'id' = sb->>'id'
				WHERE sb->'shared' = 'true'::jsonb AND eb->'shared' IS DISTINCT FROM 'true'::jsonb) AS "hidden_block_ids",
			e."visibility" = 'private' AND NOT e."location_visible" AND NOT e."description_visible"
				AND NOT EXISTS (
					SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e."details") = 'array' THEN e."details" ELSE '[]'::jsonb END) b
					WHERE b->'shared' = 'true'::jsonb) AS "shares_nothing"
		FROM "events" e
		JOIN "event_series" s ON s."id" = e."series_id" AND s."user_id" = e."user_id"
		LEFT JOIN "google_event_links" l ON l."event_id" = e."id"
		WHERE e."status" = 'pending' AND e."start_at" > now()
			AND EXISTS (SELECT 1 FROM "google_event_links" m WHERE m."series_id" = s."id" AND m."kind" = 'series')
	)
	INSERT INTO "session_sharing_choices" ("user_id", "series_id", "original_start_at", "time_zone", "series_slot", "on_rule", "visibility", "location_hidden", "description_hidden", "hidden_block_ids")
	SELECT "user_id", "series_id", "original_start_at", "time_zone", "series_slot", "extra_date" IS NOT TRUE,
		"visibility", "location_hidden", "description_hidden", "hidden_block_ids"
	FROM "sessions"
	WHERE ("visibility" IS NOT NULL OR "location_hidden" OR "description_hidden" OR "hidden_block_ids" <> '[]'::jsonb)
		AND ("kind" IS NULL OR ("kind" IN ('override','instance') AND NOT "shares_nothing"))
	ON CONFLICT DO NOTHING;
END $$;
