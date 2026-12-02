CREATE TABLE "check_ins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"event_id" uuid,
	"series_id" uuid,
	"route_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"results" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_ins_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
ALTER TABLE "event_series" ADD COLUMN "tracked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "event_series" ADD COLUMN "weekly_target" integer;--> statement-breakpoint
ALTER TABLE "event_series" ADD COLUMN "plan" jsonb;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "tracked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "weekly_target" integer;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "plan" jsonb;--> statement-breakpoint
ALTER TABLE "check_ins" ADD CONSTRAINT "check_ins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_ins" ADD CONSTRAINT "check_ins_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_ins" ADD CONSTRAINT "check_ins_series_id_event_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."event_series"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "check_ins_user_id_occurred_at_idx" ON "check_ins" USING btree ("user_id","occurred_at");--> statement-breakpoint
UPDATE event_series s SET tracked = true, weekly_target = a.weekly_target_sessions, description = COALESCE(s.description, a.description), color = COALESCE(s.color, a.color) FROM activities a WHERE s.activity_id = a.id;--> statement-breakpoint
UPDATE events e SET tracked = true, weekly_target = a.weekly_target_sessions FROM activities a WHERE e.activity_id = a.id;
