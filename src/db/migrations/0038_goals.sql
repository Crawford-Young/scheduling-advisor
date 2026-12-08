CREATE TABLE "goal_series_links" (
	"goal_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"series_id" uuid NOT NULL,
	"prompt_measure_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goal_series_links_goal_id_series_id_pk" PRIMARY KEY("goal_id","series_id")
);
--> statement-breakpoint
CREATE TABLE "goal_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"goal_id" uuid NOT NULL,
	"measure_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"label" text NOT NULL,
	"kind" text NOT NULL,
	"window" text NOT NULL,
	"aggregation" text NOT NULL,
	"comparator" text,
	"value" double precision NOT NULL,
	"value_hi" double precision,
	"baseline" double precision,
	"starts_on" date,
	"due_on" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goal_targets_goal_position_unique" UNIQUE("goal_id","position"),
	CONSTRAINT "gt_range_shape" CHECK (("goal_targets"."kind" = 'range') = ("goal_targets"."value_hi" IS NOT NULL) AND ("goal_targets"."value_hi" IS NULL OR "goal_targets"."value" < "goal_targets"."value_hi")),
	CONSTRAINT "gt_comparator_shape" CHECK (("goal_targets"."kind" IN ('reach','checkpoint')) = ("goal_targets"."comparator" IS NOT NULL)),
	CONSTRAINT "gt_change_shape" CHECK ("goal_targets"."kind" <> 'change' OR ("goal_targets"."baseline" IS NOT NULL AND "goal_targets"."value" <> 0)),
	CONSTRAINT "gt_checkpoint_due" CHECK ("goal_targets"."kind" <> 'checkpoint' OR "goal_targets"."due_on" IS NOT NULL),
	CONSTRAINT "gt_dates_ordered" CHECK ("goal_targets"."starts_on" IS NULL OR "goal_targets"."due_on" IS NULL OR "goal_targets"."starts_on" < "goal_targets"."due_on"),
	CONSTRAINT "gt_entry_maintain" CHECK ("goal_targets"."window" <> 'entry' OR "goal_targets"."kind" NOT IN ('above','below','range') OR "goal_targets"."aggregation" = 'latest')
);
--> statement-breakpoint
CREATE TABLE "goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"title" text NOT NULL,
	"kind" text DEFAULT 'ongoing' NOT NULL,
	"started_on" date NOT NULL,
	"target_date" date,
	"done_event_id" uuid,
	"share_level" text DEFAULT 'private' NOT NULL,
	"template_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goals_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "goals_milestone_has_date" CHECK (("goals"."kind" = 'milestone') = ("goals"."target_date" IS NOT NULL)),
	CONSTRAINT "goals_target_after_start" CHECK ("goals"."target_date" IS NULL OR "goals"."target_date" > "goals"."started_on")
);
--> statement-breakpoint
CREATE TABLE "measure_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"measure_id" uuid NOT NULL,
	"value" double precision NOT NULL,
	"local_date" date NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"check_in_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "measure_entries_value_range" CHECK ("measure_entries"."value" >= 0 AND "measure_entries"."value" < 1000000)
);
--> statement-breakpoint
CREATE TABLE "measures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"key" text,
	"name" text NOT NULL,
	"dimension" text NOT NULL,
	"free_unit" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "measures_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "measures_free_unit_iff_free" CHECK (("measures"."dimension" = 'free') = ("measures"."free_unit" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "mass_unit" text DEFAULT 'kg' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "distance_unit" text DEFAULT 'km' NOT NULL;--> statement-breakpoint
ALTER TABLE "goal_series_links" ADD CONSTRAINT "goal_series_links_series_id_event_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."event_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goal_series_links" ADD CONSTRAINT "goal_series_links_prompt_measure_id_measures_id_fk" FOREIGN KEY ("prompt_measure_id") REFERENCES "public"."measures"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goal_series_links" ADD CONSTRAINT "goal_series_links_goal_user_fk" FOREIGN KEY ("goal_id","user_id") REFERENCES "public"."goals"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goal_targets" ADD CONSTRAINT "goal_targets_goal_user_fk" FOREIGN KEY ("goal_id","user_id") REFERENCES "public"."goals"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goal_targets" ADD CONSTRAINT "goal_targets_measure_user_fk" FOREIGN KEY ("measure_id","user_id") REFERENCES "public"."measures"("id","user_id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "goals" ADD CONSTRAINT "goals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goals" ADD CONSTRAINT "goals_done_event_id_events_id_fk" FOREIGN KEY ("done_event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measure_entries" ADD CONSTRAINT "measure_entries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measure_entries" ADD CONSTRAINT "measure_entries_check_in_id_check_ins_id_fk" FOREIGN KEY ("check_in_id") REFERENCES "public"."check_ins"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measure_entries" ADD CONSTRAINT "measure_entries_measure_user_fk" FOREIGN KEY ("measure_id","user_id") REFERENCES "public"."measures"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measures" ADD CONSTRAINT "measures_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "goal_series_links_series_idx" ON "goal_series_links" USING btree ("user_id","series_id");--> statement-breakpoint
CREATE INDEX "goal_targets_measure_idx" ON "goal_targets" USING btree ("measure_id");--> statement-breakpoint
CREATE INDEX "goals_user_idx" ON "goals" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "measure_entries_user_measure_date_idx" ON "measure_entries" USING btree ("user_id","measure_id","local_date");--> statement-breakpoint
CREATE UNIQUE INDEX "measure_entries_check_in_measure_idx" ON "measure_entries" USING btree ("check_in_id","measure_id") WHERE "measure_entries"."check_in_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "measures_user_name_idx" ON "measures" USING btree ("user_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "measures_user_key_idx" ON "measures" USING btree ("user_id","key") WHERE "measures"."key" IS NOT NULL;