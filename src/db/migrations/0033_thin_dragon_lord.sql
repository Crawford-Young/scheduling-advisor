ALTER TABLE "calendar_prefs" ADD COLUMN "reminders_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "event_series" ADD COLUMN "remind_minutes_before" integer;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "remind_minutes_before" integer;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "reminder_sent_at" timestamp with time zone;