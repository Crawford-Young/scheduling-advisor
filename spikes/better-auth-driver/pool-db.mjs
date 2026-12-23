// Better Auth's own transactional connection: `Pool` from @neondatabase/serverless
// (the package the repo already uses) under `drizzle-orm/neon-serverless`. The
// rest of the app would stay on neon-http (neon-db.mjs).
//
// Test-only wiring, like the fetch preload is for neon-http: neonConfig points
// the driver's WebSocket at the local proxy (ws-proxy.mjs) over plain ws://, and
// the connection string names a placeholder host that never resolves. Against
// Neon none of these neonConfig settings would be set.
import { Pool, neonConfig } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-serverless'
import { logStatement } from './neon-db.mjs'
import { POOL_SETTINGS, handlePoolErrors, instrumentPool, spyTransactions } from './pool-common.mjs'
import { PLACEHOLDER_HOST } from './ws-proxy.mjs'

/**
 * @param {object} args
 * @param {number} args.wsProxyPort the local proxy's port
 */
export function configureLocalWebSocket({ wsProxyPort }) {
  neonConfig.wsProxy = (host, port) => `127.0.0.1:${wsProxyPort}/v1?address=${host}:${port}`
  neonConfig.useSecureWebSocket = false
  // Neon's defaults pipeline the TLS and password messages; local trust auth needs neither.
  neonConfig.pipelineTLS = false
  neonConfig.pipelineConnect = false
}

/** postgres://<user>@<placeholder host>/<database>, from the disposable database's URL. */
export function placeholderConnectionString(pgUrl) {
  const url = new URL(pgUrl)
  return `postgresql://${url.username}@${PLACEHOLDER_HOST}/${url.pathname.slice(1)}`
}

/**
 * One Pool and its drizzle instance, with both error listeners
 * (pool-common.mjs handlePoolErrors: idle clients and checked-out ones).
 *
 * @param {object} args
 * @param {Record<string, unknown>} args.schema
 * @param {string} args.connectionString
 * @param {boolean} [args.observe] log statements, spy and instrument (off for latency)
 * @param {(error: Error) => void} [args.onPoolError] stands in for the app's logger
 */
export function createPoolDb({ schema, connectionString, observe = true, onPoolError }) {
  const pool = new Pool({ connectionString, ...POOL_SETTINGS })
  const { poolErrors, clientErrors } = handlePoolErrors(pool, onPoolError)
  const instrumentation = observe ? instrumentPool(pool) : null
  const db = drizzle({
    client: pool,
    schema,
    ...(observe ? { logger: { logQuery: logStatement } } : {}),
  })
  if (observe) spyTransactions(db)
  return { db, pool, poolErrors, clientErrors, instrumentation }
}
