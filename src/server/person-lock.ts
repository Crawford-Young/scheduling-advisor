import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { users } from '@/db/schema'

/**
 * The first statement of a batch that writes one person's Google sign-ins or
 * connection: such writes take turns, whatever order each then locks its rows
 * in. Deleting the account starts with this row too. A write that waited reads
 * what the one before it saved, a new row included: each statement of a batch
 * has its own snapshot (src/db/index.ts). `for no key update` leaves rows that
 * reference the person (a new session) free to be written meanwhile.
 */
export function lockPerson(userId: string) {
  return db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update')
}
