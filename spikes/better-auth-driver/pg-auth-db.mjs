// The module-scope instance, as the app would hold it (one Pool per server
// instance, created on first import and shared by every request).
import * as schema from './auth-schema.mjs'
import { createPgPoolDb } from './pg-pool-db.mjs'

export const { db, pool, poolErrors, clientErrors, instrumentation } = createPgPoolDb({
  schema,
  connectionString: process.env.E2E_PG_URL,
})
