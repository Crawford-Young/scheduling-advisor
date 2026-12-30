-- One statement on purpose: the migrator sends each statement on its own, so this
-- is what makes the table, its foreign key and its index land together or not at
-- all. Safe to run again. The foreign key locks "promotions" against changes to a
-- deal: rather than queue behind a long transaction, it gives up after five seconds.
DO $$ BEGIN
	SET LOCAL lock_timeout = '5s';
	CREATE TABLE IF NOT EXISTS "deleted_account_grants" (
		"email_hash" text NOT NULL,
		"promotion_id" uuid NOT NULL,
		"deleted_on" date NOT NULL,
		CONSTRAINT "deleted_account_grants_email_hash_promotion_id_pk" PRIMARY KEY("email_hash","promotion_id"),
		CONSTRAINT "deleted_account_grants_hash_format" CHECK ("deleted_account_grants"."email_hash" ~ '^[0-9a-f]{64}$'),
		CONSTRAINT "deleted_account_grants_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE no action ON UPDATE no action
	);
	CREATE INDEX IF NOT EXISTS "deleted_account_grants_promotion_id_idx" ON "deleted_account_grants" USING btree ("promotion_id");
END $$;
