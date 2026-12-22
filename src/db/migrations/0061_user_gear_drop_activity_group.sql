-- Contract step of #786: drop the old group column the code stopped naming
-- (0060 gave it a default, and the code since names only user_id, name,
-- name_key and series_id). Apply ONLY after the 0060 code is live: older code
-- still writes the column. IF EXISTS on both drops, so a re-run is a no-op
-- (neon-http has no transactions), as in 0032.
ALTER TABLE "user_gear" DROP CONSTRAINT IF EXISTS "user_gear_activity_group_valid";--> statement-breakpoint
ALTER TABLE "user_gear" DROP COLUMN IF EXISTS "activity_group";
