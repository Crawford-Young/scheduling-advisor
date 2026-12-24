-- cybond-specs#5: two indexes for the push reminder sender, which comes after
-- them (docs/agents/database-and-migrations.md). No column, no row written.
--
-- events_push_due_idx holds the timed events with a lead, by start. The sender
-- looks for due events across every user, so no index led by user_id serves it.
-- push_subscriptions_user_id_idx serves the reads of a person's devices and the
-- user_id FK's ON DELETE CASCADE.
--
-- Locks: CREATE INDEX (not CONCURRENTLY) blocks writes to its table while it
-- builds, never reads.
--
-- Idempotent: both are IF NOT EXISTS. The neon-http migrator has no
-- transactions, so a failure can leave only the first applied; a re-run adds the
-- second.
CREATE INDEX IF NOT EXISTS "events_push_due_idx" ON "events" USING btree ("start_at") WHERE not "events"."all_day" and "events"."remind_minutes_before" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "push_subscriptions_user_id_idx" ON "push_subscriptions" USING btree ("user_id");
