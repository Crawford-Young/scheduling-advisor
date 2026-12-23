CREATE TABLE "email_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"purpose" text NOT NULL,
	"code_hash" text NOT NULL,
	"tries_left" smallint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "email_codes_purpose_known" CHECK ("email_codes"."purpose" IN ('reset-start', 'reset-finish', 'set-up'))
);
--> statement-breakpoint
CREATE TABLE "mfa_resets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"cancel_token_hash" text NOT NULL,
	"device_cancel_allowed" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"outcome" text,
	CONSTRAINT "mfa_resets_cancel_token_hash_unique" UNIQUE("cancel_token_hash"),
	CONSTRAINT "mfa_resets_outcome_known" CHECK ("mfa_resets"."outcome" IN ('device-cancelled', 'sign-in-cancelled', 'email-cancelled', 'finished', 'lapsed')),
	CONSTRAINT "mfa_resets_closed_has_outcome" CHECK (("mfa_resets"."closed_at" IS NULL) = ("mfa_resets"."outcome" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD COLUMN "email_passed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "must_set_up_mfa" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "email_codes" ADD CONSTRAINT "email_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_codes" ADD CONSTRAINT "email_codes_session_id_auth_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."auth_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mfa_resets" ADD CONSTRAINT "mfa_resets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "email_codes_session_purpose_unq" ON "email_codes" USING btree ("session_id","purpose");--> statement-breakpoint
CREATE INDEX "email_codes_user_id_idx" ON "email_codes" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mfa_resets_one_open_unq" ON "mfa_resets" USING btree ("user_id") WHERE "mfa_resets"."closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "mfa_resets_user_id_idx" ON "mfa_resets" USING btree ("user_id");