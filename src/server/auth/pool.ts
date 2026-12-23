import 'server-only'
import { attachDatabasePool } from '@vercel/functions'
import { Pool } from 'pg'
import { logger } from '@/lib/logger'
import { pooledUrl } from './pooled-url'

/** Connections one app instance may hold. Neon's pooler shares the real ones out. */
const MAX_CONNECTIONS = 3
const IDLE_TIMEOUT_MS = 10_000
const CONNECT_TIMEOUT_MS = 5_000

/**
 * The sign-in engine's own connections, and nothing else's: it needs a real
 * transaction, which the app's `db` (neon-http) has only as a batch. Behind a
 * transaction pooler, so no SET, LISTEN or advisory lock may be used on it.
 *
 * A dropped connection emits `error` on the Pool while idle and on the client
 * while in use. Without a listener on both, Node ends the process.
 */
export function createAuthPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString: pooledUrl(connectionString),
    max: MAX_CONNECTIONS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  })
  const onError = (err: Error): void => {
    logger.warn({ err }, 'sign-in database connection lost')
  }
  pool.on('error', onError)
  pool.on('connect', (client) => client.on('error', onError))
  // On Vercel, keeps the instance awake until idle connections have closed.
  attachDatabasePool(pool)
  return pool
}
