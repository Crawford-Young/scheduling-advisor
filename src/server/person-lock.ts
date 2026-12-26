import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { users } from '@/db/schema'

/**
 * The first statement of every batch that writes one person's rows in
 * `accounts`, `connections`, `google_import_calendars` or `google_event_links`:
 * such writes take turns, whatever order each then locks its rows in. Deleting
 * the account starts with this row too. A write that waited reads what the one
 * before it saved, a new row included: each statement of a batch has its own
 * snapshot (src/db/index.ts). A read done before the batch may be older than
 * the wait. `for no key update` leaves rows that reference the person (a new
 * session) free to be written meanwhile. Deleting events or series also frees
 * their links through the foreign key: a series delete takes this lock
 * (`deleteSeriesFor`), other such deletes do not.
 */
export function lockPerson(userId: string) {
  return db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update')
}
