-- One statement on purpose: the migrator sends each statement on its own, so this
-- is what makes the table and the column land together or not at all. Safe to run again. Its foreign keys and the new column lock tables the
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
END $$;
