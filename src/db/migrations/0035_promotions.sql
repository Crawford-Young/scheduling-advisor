CREATE TABLE "promotion_grants" (
	"user_id" text NOT NULL,
	"promotion_id" uuid NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ledger_entry_id" uuid NOT NULL,
	CONSTRAINT "promotion_grants_user_id_promotion_id_pk" PRIMARY KEY("user_id","promotion_id"),
	CONSTRAINT "promotion_grants_ledger_entry_id_unique" UNIQUE("ledger_entry_id")
);
--> statement-breakpoint
CREATE TABLE "promotions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text,
	"label" text NOT NULL,
	"tokens" integer NOT NULL,
	"kind" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"max_grants" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "promotions_tokens_positive" CHECK ("promotions"."tokens" > 0),
	CONSTRAINT "promotions_max_grants_positive" CHECK ("promotions"."max_grants" IS NULL OR "promotions"."max_grants" > 0),
	CONSTRAINT "promotions_window_ordered" CHECK ("promotions"."ends_at" > "promotions"."starts_at"),
	CONSTRAINT "promotions_code_matches_kind" CHECK (("promotions"."kind" = 'code') = ("promotions"."code" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "promotion_grants" ADD CONSTRAINT "promotion_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promotion_grants" ADD CONSTRAINT "promotion_grants_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "promotion_grants_promotion_id_idx" ON "promotion_grants" USING btree ("promotion_id");--> statement-breakpoint
CREATE UNIQUE INDEX "promotions_code_lower_idx" ON "promotions" USING btree (lower("code"));