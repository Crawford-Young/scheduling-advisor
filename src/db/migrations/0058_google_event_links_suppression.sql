ALTER TABLE "google_event_links" ADD COLUMN "suppression" text;--> statement-breakpoint
ALTER TABLE "google_event_links" ADD CONSTRAINT "google_event_links_suppression_valid" CHECK ("google_event_links"."suppression" IN ('match','deleted'));--> statement-breakpoint
UPDATE "google_event_links" SET "suppression" = 'deleted' WHERE "state" = 'suppressed' AND "suppression" IS NULL AND ("released_at" IS NOT NULL OR "kind" IN ('series','instance','cancelled'));--> statement-breakpoint
UPDATE "google_event_links" SET "suppression" = 'match' WHERE "state" = 'suppressed' AND "suppression" IS NULL;