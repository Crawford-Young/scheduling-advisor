import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { env } from '@/env'
import { redactQueryErrors } from './query-errors'
import * as schema from './schema'

// Every `db.batch` is one transaction at READ COMMITTED, whatever the
// database's own default. Postgres's default already is, so nothing changes
// today; pinned because the batches that begin with `lockPerson`
// (src/server/person-lock.ts) and a returned payment
// (src/server/stripe-refund.ts) rely on it: the next statement takes a fresh
// snapshot after waiting on the person's row lock, and REPEATABLE READ would
// keep the one from before.
const sql = neon(env.DATABASE_URL, { isolationLevel: 'ReadCommitted' })

// A failed statement rethrows without its bound values (src/db/query-errors.ts).
redactQueryErrors()

export const db = drizzle(sql, { schema })
