CREATE TABLE "connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"provider_account_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"expires_at" timestamp with time zone,
	"scopes" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connections_provider_valid" CHECK ("connections"."provider" IN ('google','outlook')),
	CONSTRAINT "connections_status_valid" CHECK ("connections"."status" IN ('active','reconnect_needed')),
	CONSTRAINT "connections_tokens_encrypted" CHECK ("connections"."access_token" LIKE 'v1:%' AND "connections"."refresh_token" LIKE 'v1:%'),
	CONSTRAINT "connections_status_matches_tokens" CHECK (("connections"."status" = 'active') = ("connections"."refresh_token" IS NOT NULL) AND ("connections"."status" = 'active' OR "connections"."access_token" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connections_user_provider_unq" ON "connections" USING btree ("user_id","provider");