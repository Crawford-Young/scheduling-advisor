ALTER TABLE "calendar_prefs" ADD COLUMN "share_details_by_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_prefs" ADD COLUMN "sharing_setup_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "event_series" ADD COLUMN "location_visible" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "event_series" ADD COLUMN "description_visible" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "location_visible" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "description_visible" boolean DEFAULT false NOT NULL;