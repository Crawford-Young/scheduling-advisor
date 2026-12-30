// The database half of deleting an account. Everything a person has is tied to
// `users` by foreign keys that cascade, except sign-in tokens, which are keyed
// by email. One row stays for each deal the account was credited with: a hash of
// the sign-in email, the deal and the day (docs/agents/promotions.md).
// tests/integration/account-delete.pg.test.ts holds this for every
// table, so a new table that keeps a person's rows fails there.
import 'server-only'

import { sql } from 'drizzle-orm'
import { db } from '@/db'

/**
 * Deletes the person and all their rows in ONE batch (one transaction), so
 * either everything goes or nothing does. The first statement locks the person
 * in the mode that also waits for a write of a row that references them, so the
 * second sees every deal credited before it, and none can be added after. The
 * address of the sign-in tokens is read from the row as it is deleted, never
 * passed in. `emailHash` is the sign-in email's `dealEmailHash`; null keeps no
 * deal. Answers false when there was no such account. Rejects when a statement
 * fails. Plain server module: the caller passes the userId it got from auth().
 */
export async function deleteAccountRows(
  userId: string,
  emailHash: string | null,
): Promise<boolean> {
  const lock = db.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`)
  const remove = db.execute(sql`
    WITH kept AS (
      INSERT INTO deleted_account_grants (email_hash, promotion_id, deleted_on)
      SELECT ${emailHash}::text, g.promotion_id, (now() AT TIME ZONE 'UTC')::date
      FROM promotion_grants g JOIN token_ledger l ON l.id = g.ledger_entry_id
      WHERE g.user_id = ${userId} AND ${emailHash}::text IS NOT NULL
      ON CONFLICT DO NOTHING
    ), person AS (
      DELETE FROM users WHERE id = ${userId} RETURNING id, email
    ), sign_in_tokens AS (
      DELETE FROM verification_tokens t USING person
      WHERE lower(t.identifier) = lower(person.email)
    )
    SELECT id FROM person`)
  const [, { rows }] = await db.batch([lock, remove])
  return rows.length > 0
}
