-- Data-only (#758): apply it right before the feature deploy, while only the
-- old code is live (READY-MIGRATE). First 0052's backfill again, verbatim: an
-- item the old code added after 0052 names only its group, and this files it
-- like the rest. The block is idempotent and touches only null series_id rows.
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
END $$;--> statement-breakpoint
-- Then no item names a group any more: the feature code writes 'other' on
-- every insert and shows an item under its series, or under Other. Never run
-- the block above again after this: an item the old code adds between this
-- migration and the deploy still names a group (it shows under Other, nothing
-- is lost), and the block would file it, and re-file any item whose series was
-- deleted since. A later contract migration drops activity_group.
UPDATE "user_gear" SET "activity_group" = 'other' WHERE "activity_group" <> 'other';
