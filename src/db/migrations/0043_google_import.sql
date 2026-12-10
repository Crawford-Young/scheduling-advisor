CREATE TABLE "google_event_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"calendar_id" text NOT NULL,
	"google_event_id" text NOT NULL,
	"recurring_event_id" text,
	"original_start_at" timestamp with time zone,
	"kind" text NOT NULL,
	"event_id" uuid,
	"series_id" uuid,
	"etag" text NOT NULL,
	"exdates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"expanded_through" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "google_event_links_user_calendar_event_unique" UNIQUE("user_id","calendar_id","google_event_id"),
	CONSTRAINT "google_event_links_target_count" CHECK (num_nonnulls("google_event_links"."event_id", "google_event_links"."series_id") <= CASE WHEN "google_event_links"."kind" = 'fallback' OR "google_event_links"."state" = 'suppressed' THEN 0 ELSE 1 END),
	CONSTRAINT "google_event_links_state_valid" CHECK ("google_event_links"."state" IN ('active','suppressed','detached')),
	CONSTRAINT "google_event_links_kind_valid" CHECK ("google_event_links"."kind" IN ('event','series','override','instance','cancelled','fallback')),
	CONSTRAINT "google_event_links_kind_shape" CHECK (CASE "google_event_links"."kind"
        WHEN 'event' THEN "google_event_links"."series_id" IS NULL AND "google_event_links"."recurring_event_id" IS NULL AND "google_event_links"."original_start_at" IS NULL
        WHEN 'series' THEN "google_event_links"."event_id" IS NULL AND "google_event_links"."recurring_event_id" IS NULL AND "google_event_links"."original_start_at" IS NULL
        WHEN 'cancelled' THEN "google_event_links"."event_id" IS NULL AND "google_event_links"."recurring_event_id" IS NOT NULL AND "google_event_links"."original_start_at" IS NOT NULL
        WHEN 'fallback' THEN "google_event_links"."event_id" IS NULL AND "google_event_links"."series_id" IS NULL AND "google_event_links"."recurring_event_id" IS NULL AND "google_event_links"."original_start_at" IS NULL
        ELSE "google_event_links"."series_id" IS NULL AND "google_event_links"."recurring_event_id" IS NOT NULL AND "google_event_links"."original_start_at" IS NOT NULL
      END),
	CONSTRAINT "google_event_links_exdates_series_only" CHECK (jsonb_typeof("google_event_links"."exdates") = 'array' AND ("google_event_links"."kind" = 'series' OR "google_event_links"."exdates" = '[]'::jsonb)),
	CONSTRAINT "google_event_links_expanded_through_fallback_only" CHECK ("google_event_links"."expanded_through" IS NULL OR "google_event_links"."kind" = 'fallback'),
	CONSTRAINT "google_event_links_calendar_id_not_alias" CHECK ("google_event_links"."calendar_id" <> 'primary')
);
--> statement-breakpoint
CREATE TABLE "google_import_calendars" (
	"user_id" text NOT NULL,
	"calendar_id" text NOT NULL,
	"summary" text NOT NULL,
	"time_zone" text,
	"access_role" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"selected" boolean DEFAULT false NOT NULL,
	"sync_token" text,
	"first_synced_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"last_summary" jsonb,
	"sync_locked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "google_import_calendars_pk" PRIMARY KEY("user_id","calendar_id"),
	CONSTRAINT "google_import_calendars_access_role_valid" CHECK ("google_import_calendars"."access_role" IN ('owner','writer','reader','freeBusyReader')),
	CONSTRAINT "google_import_calendars_calendar_id_not_alias" CHECK ("google_import_calendars"."calendar_id" <> 'primary'),
	CONSTRAINT "google_import_calendars_last_error_length" CHECK (char_length("google_import_calendars"."last_error") <= 200)
);
--> statement-breakpoint
ALTER TABLE "google_event_links" ADD CONSTRAINT "google_event_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_event_links" ADD CONSTRAINT "google_event_links_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_event_links" ADD CONSTRAINT "google_event_links_series_id_event_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."event_series"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_event_links" ADD CONSTRAINT "google_event_links_calendar_fk" FOREIGN KEY ("user_id","calendar_id") REFERENCES "public"."google_import_calendars"("user_id","calendar_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_import_calendars" ADD CONSTRAINT "google_import_calendars_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "google_event_links_master_idx" ON "google_event_links" USING btree ("user_id","calendar_id","recurring_event_id") WHERE "google_event_links"."recurring_event_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "google_event_links_event_id_unique" ON "google_event_links" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "google_event_links_series_id_idx" ON "google_event_links" USING btree ("series_id");--> statement-breakpoint
CREATE UNIQUE INDEX "google_event_links_series_master_unique" ON "google_event_links" USING btree ("series_id") WHERE "google_event_links"."kind" = 'series';--> statement-breakpoint
CREATE INDEX "google_import_calendars_selected_idx" ON "google_import_calendars" USING btree ("last_synced_at") WHERE "google_import_calendars"."selected";