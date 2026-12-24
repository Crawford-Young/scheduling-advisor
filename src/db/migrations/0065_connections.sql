-- One statement on purpose: the migrator sends each statement on its own, so this
-- is what makes the table, its foreign key and its index land together or not at
-- all. Safe to run again. The foreign key locks "users": rather than queue behind
-- a long transaction and hold up sign-ins, it gives up after five seconds.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	CREATE TABLE IF NOT EXISTS "connections" (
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
		CONSTRAINT "connections_status_matches_tokens" CHECK (("connections"."status" = 'active') = ("connections"."refresh_token" IS NOT NULL) AND ("connections"."status" = 'active' OR "connections"."access_token" IS NULL)),
		CONSTRAINT "connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
	);
	CREATE UNIQUE INDEX IF NOT EXISTS "connections_user_provider_unq" ON "connections" USING btree ("user_id","provider");
END $$;
