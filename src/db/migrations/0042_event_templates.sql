CREATE TABLE "event_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"duration_minutes" integer NOT NULL,
	"color" text,
	"details" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_templates_name_length" CHECK (char_length("event_templates"."name") BETWEEN 1 AND 60),
	CONSTRAINT "event_templates_title_length" CHECK (char_length("event_templates"."title") BETWEEN 1 AND 200),
	CONSTRAINT "event_templates_duration_positive" CHECK ("event_templates"."duration_minutes" > 0)
);
--> statement-breakpoint
ALTER TABLE "event_templates" ADD CONSTRAINT "event_templates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_templates_user_id_idx" ON "event_templates" USING btree ("user_id");