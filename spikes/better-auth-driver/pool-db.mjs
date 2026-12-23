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
import { driverLog, logStatement, record } from './neon-db.mjs'
import { PLACEHOLDER_HOST } from './ws-proxy.mjs'

/** Kept small: per instance, so each warm instance holds at most this many connections. */
export const POOL_MAX = 3
const IDLE_TIMEOUT_MS = 10_000
const CONNECTION_TIMEOUT_MS = 5_000
/** Lets the drop check find this pool's backends in pg_stat_activity. */
export const POOL_APPLICATION_NAME = 'bauth-pool'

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
 * One Pool and its drizzle instance. The pool's `error` event is always handled:
 * pg-pool emits it when an IDLE client's connection dies (a terminated backend,
 * a dropped socket), and an unhandled `error` event throws and ends the process.
 * pg-pool has already removed that client, so the next checkout opens a new one.
 *
 * @param {object} args
 * @param {Record<string, unknown>} args.schema
 * @param {string} args.connectionString
 * @param {boolean} [args.observe] log statements and spy on db.transaction (off for latency)
 * @param {(error: Error) => void} [args.onPoolError] stands in for the app's logger
 */
export function createPoolDb({ schema, connectionString, observe = true, onPoolError }) {
  const pool = new Pool({
    connectionString,
    max: POOL_MAX,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    application_name: POOL_APPLICATION_NAME,
  })
  const poolErrors = []
  pool.on('error', (error) => {
    poolErrors.push({ message: error.message, code: error.code ?? null })
    onPoolError?.(error)
  })
  const db = drizzle({
    client: pool,
    schema,
    ...(observe ? { logger: { logQuery: logStatement } } : {}),
  })
  if (observe) {
    const realTransaction = db.transaction.bind(db)
    db.transaction = (...args) => {
      record(driverLog.dbTransaction, new Error('db.transaction'))
      return realTransaction(...args)
    }
  }
  return { db, pool, poolErrors }
}
