// The old `user_gear.activity_group` column (#786), put back on a schema the
// migrator has taken past 0061, which dropped it. The suites for the
// migrations written while it existed (0052, 0053, 0060, 0061) run on the
// column as 0040 and 0060 left it: text NOT NULL DEFAULT 'other', checked
// against the five old groups. Each suite mocks `server-only` itself.

import { runStatements } from './migrations'

/** The column and its CHECK as they stood before 0061, as Postgres statements. */
export const RESTORE_ACTIVITY_GROUP: readonly string[] = [
  `ALTER TABLE "user_gear" ADD COLUMN "activity_group" text DEFAULT 'other' NOT NULL`,
  `ALTER TABLE "user_gear" ADD CONSTRAINT "user_gear_activity_group_valid" CHECK ("user_gear"."activity_group" IN ('workout','stretch','read','code','other'))`,
]

/** Takes `user_gear` back to before 0061: the old group column and its CHECK. */
export async function restoreActivityGroup(): Promise<void> {
  await runStatements(RESTORE_ACTIVITY_GROUP)
}
