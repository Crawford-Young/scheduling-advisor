-- One statement on purpose: the migrator sends each statement on its own, so this
-- is what makes the table, its foreign key and its index land together or not at
-- all. Safe to run again. The foreign key locks "users": rather than queue behind
-- a long transaction and hold up sign-ins, it gives up after five seconds.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	CREATE TABLE IF NOT EXISTS "site_block_rules" (
		"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
		"user_id" text NOT NULL,
		"domain" text NOT NULL,
		"unblock_titles" jsonb DEFAULT '[]'::jsonb NOT NULL,
		"created_at" timestamp with time zone DEFAULT now() NOT NULL,
		"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
		CONSTRAINT "site_block_rules_domain_length" CHECK (char_length("site_block_rules"."domain") BETWEEN 1 AND 253),
		CONSTRAINT "site_block_rules_domain_lowercase" CHECK ("site_block_rules"."domain" = lower("site_block_rules"."domain")),
		CONSTRAINT "site_block_rules_unblock_titles_array" CHECK (jsonb_typeof("site_block_rules"."unblock_titles") = 'array'),
		CONSTRAINT "site_block_rules_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
	);
	CREATE UNIQUE INDEX IF NOT EXISTS "site_block_rules_user_domain_unq" ON "site_block_rules" USING btree ("user_id","domain");
END $$;
