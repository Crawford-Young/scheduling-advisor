import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { env } from '@/env'
import { redactQueryErrors } from './query-errors'
import * as schema from './schema'

const sql = neon(env.DATABASE_URL)

// A failed statement rethrows without its bound values (src/db/query-errors.ts).
redactQueryErrors()

export const db = drizzle(sql, { schema })
