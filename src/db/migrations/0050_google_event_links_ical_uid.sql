ALTER TABLE "google_event_links" ADD COLUMN "ical_uid" text;--> statement-breakpoint
ALTER TABLE "google_event_links" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "google_event_links_user_ical_uid_idx" ON "google_event_links" USING btree ("user_id","ical_uid") WHERE "google_event_links"."ical_uid" IS NOT NULL;