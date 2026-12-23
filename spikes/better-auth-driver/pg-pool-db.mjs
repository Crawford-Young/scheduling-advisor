// Better Auth's own transactional connection on node-postgres: a `pg` Pool under
// `drizzle-orm/node-postgres`, handed to Vercel's attachDatabasePool so a
// suspending Fluid instance first lets idle clients close. The rest of the app
// would stay on neon-http (neon-db.mjs).
//
// Here the Pool connects straight to the disposable local database. Against
// Neon it would take the pooled connection string over TLS; nothing below
// changes for that.
import { attachDatabasePool } from '@vercel/functions'
import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { logStatement } from './neon-db.mjs'
import { POOL_SETTINGS, handlePoolErrors, instrumentPool, spyTransactions } from './pool-common.mjs'
import { assertDisposableDatabaseUrl } from './support/disposable-database.mjs'

/**
 * One Pool and its drizzle instance.
 *
 * @param {object} args
 * @param {Record<string, unknown>} args.schema
 * @param {string} args.connectionString a disposable local database (checked)
 * @param {boolean} [args.observe] log statements, spy and instrument (off for latency)
 * @param {(error: Error) => void} [args.onPoolError] stands in for the app's logger
 */
export function createPgPoolDb({ schema, connectionString, observe = true, onPoolError }) {
  assertDisposableDatabaseUrl(connectionString)
  const pool = new pg.Pool({ connectionString, ...POOL_SETTINGS })
  const { poolErrors, clientErrors } = handlePoolErrors(pool, onPoolError)
  attachDatabasePool(pool)
  const instrumentation = observe ? instrumentPool(pool) : null
  const db = drizzle({
    client: pool,
    schema,
    ...(observe ? { logger: { logQuery: logStatement } } : {}),
  })
  if (observe) spyTransactions(db)
  return { db, pool, poolErrors, clientErrors, instrumentation }
}
