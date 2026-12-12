ALTER TABLE "event_series" ADD COLUMN "uses_gear" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_gear" ADD COLUMN "series_id" uuid;--> statement-breakpoint
ALTER TABLE "user_gear" ADD CONSTRAINT "user_gear_series_id_event_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."event_series"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_gear_series_id_idx" ON "user_gear" USING btree ("series_id");--> statement-breakpoint
-- Hand-appended backfill (#758): file each existing item under one of its
-- owner's series whose title is the item's old group label (case and outer
-- spaces, tabs and line breaks ignored), and mark that series as using gear.
--
-- ONE statement on purpose, like 0028: the neon-http migrator has no
-- transactions, and a single DO block commits all or nothing. Re-runnable: it
-- only touches items with no series yet, and is skipped once the contract
-- migration has dropped activity_group. Several matching series: tracked
-- first, then the oldest, then the lowest id. 'other' items and items with no
-- matching series keep a null series_id (shown under Other). No row is
-- deleted, and no other column (updated_at included) is written.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_gear' AND column_name = 'activity_group'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_gear' AND column_name = 'series_id'
  ) THEN
    -- The labels are GEAR_GROUP_LABELS in src/lib/gear.ts ('other' is left out).
    WITH labels (activity_group, label) AS (
      VALUES ('workout', 'Workout'), ('stretch', 'Stretch'), ('read', 'Read'), ('code', 'Code')
    ), picks AS (
      SELECT DISTINCT ON (g.id) g.id AS gear_id, s.id AS series_id
      FROM user_gear g
      JOIN labels l ON l.activity_group = g.activity_group
      JOIN event_series s ON s.user_id = g.user_id AND lower(btrim(s.title, E' \t\r\n')) = lower(l.label)
      WHERE g.series_id IS NULL
      ORDER BY g.id, s.tracked DESC, s.created_at ASC, s.id ASC
    ), mapped AS (
      UPDATE user_gear g SET series_id = p.series_id
      FROM picks p
      WHERE g.id = p.gear_id
      RETURNING g.series_id
    )
    UPDATE event_series s SET uses_gear = true
    WHERE s.id IN (SELECT series_id FROM mapped) AND s.uses_gear = false;
  END IF;
END $$;
