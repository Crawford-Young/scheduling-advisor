CREATE TABLE "series_merge_events" (
	"merge_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"from_series_id" uuid,
	"kind" text NOT NULL,
	CONSTRAINT "series_merge_events_merge_id_event_id_pk" PRIMARY KEY("merge_id","event_id"),
	CONSTRAINT "series_merge_events_kind_valid" CHECK ("series_merge_events"."kind" IN ('reparented','inserted'))
);
--> statement-breakpoint
CREATE TABLE "series_merges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"target_series_id" uuid NOT NULL,
	"target_created" boolean NOT NULL,
	"target_before" jsonb,
	"sources" jsonb NOT NULL,
	"merged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"target_stamp_after" timestamp,
	"undone_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "event_series" ADD COLUMN "day_variants" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "event_series" ADD COLUMN "merged_into_id" uuid;--> statement-breakpoint
ALTER TABLE "series_merge_events" ADD CONSTRAINT "series_merge_events_merge_id_series_merges_id_fk" FOREIGN KEY ("merge_id") REFERENCES "public"."series_merges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "series_merges" ADD CONSTRAINT "series_merges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "series_merges" ADD CONSTRAINT "series_merges_target_series_id_event_series_id_fk" FOREIGN KEY ("target_series_id") REFERENCES "public"."event_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "series_merges_user_idx" ON "series_merges" USING btree ("user_id","merged_at");--> statement-breakpoint
CREATE INDEX "series_merges_target_series_id_idx" ON "series_merges" USING btree ("target_series_id");--> statement-breakpoint
ALTER TABLE "event_series" ADD CONSTRAINT "event_series_merged_into_id_event_series_id_fk" FOREIGN KEY ("merged_into_id") REFERENCES "public"."event_series"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_series_merged_into_id_idx" ON "event_series" USING btree ("merged_into_id");--> statement-breakpoint
ALTER TABLE "event_series" ADD CONSTRAINT "event_series_day_variants_array" CHECK (jsonb_typeof("event_series"."day_variants") = 'array');