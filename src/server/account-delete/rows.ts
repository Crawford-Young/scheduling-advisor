// The database half of deleting an account. Everything a person has is tied to
// `users` by foreign keys that cascade, except sign-in tokens, which are keyed
// by email. tests/integration/account-delete.pg.test.ts holds this for every
// table, so a new table that keeps a person's rows fails there.
import 'server-only'

import { sql } from 'drizzle-orm'
import { db } from '@/db'

/**
 * Deletes the person and all their rows in ONE statement (neon-http has no
 * transactions), so either everything goes or nothing does. The address is
 * read from the row as it is deleted, never passed in. Answers false when
 * there was no such account. Rejects when the statement fails.
 * Plain server module: the caller passes the userId it got from auth().
 */
export async function deleteAccountRows(userId: string): Promise<boolean> {
  const { rows } = await db.execute(sql`
    WITH person AS (
      DELETE FROM users WHERE id = ${userId} RETURNING id, email
    ), sign_in_tokens AS (
      DELETE FROM verification_tokens t USING person
      WHERE lower(t.identifier) = lower(person.email)
    )
    SELECT id FROM person`)
  return rows.length > 0
}
