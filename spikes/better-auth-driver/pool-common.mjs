// What both Pools share (pool-db.mjs: neon-serverless; pg-pool-db.mjs: node-postgres).
// Both are pg-pool underneath, so the settings, the error handling and the
// test-only instrumentation apply to either unchanged.
import { takeDropRequest } from './fault.mjs'
import { driverLog, record } from './neon-db.mjs'

/** Kept small: per instance, so each warm instance holds at most this many connections. */
export const POOL_MAX = 3
/** Lets the drop checks find this pool's backends in pg_stat_activity. */
export const POOL_APPLICATION_NAME = 'bauth-pool'
export const POOL_SETTINGS = {
  max: POOL_MAX,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 5_000,
  application_name: POOL_APPLICATION_NAME,
}
const DROP_WAIT_MS = 5_000
const DROP_POLL_MS = 10

function described(error) {
  return { message: error.message, code: error.code ?? null }
}

/**
 * The production wiring: without it a dead connection's `error` event has no
 * listener, and an unhandled `error` event ends the process.
 *
 * - The pool's `error` event covers IDLE clients: pg-pool listens on each idle
 *   client and re-emits there, after removing that client.
 * - pg-pool drops that listener while a client is checked out, so a backend
 *   dying between two statements of a transaction emits `error` on the CLIENT
 *   with nobody listening. The per-client listener, attached once on `connect`,
 *   covers that; the failed query still rejects into the caller, and the client
 *   is no longer queryable, so pg-pool discards it on release.
 *
 * @param {import('pg').Pool} pool
 * @param {(error: Error) => void} [onError] stands in for the app's logger
 */
export function handlePoolErrors(pool, onError) {
  const poolErrors = []
  const clientErrors = []
  pool.on('error', (error) => {
    poolErrors.push(described(error))
    onError?.(error)
  })
  pool.on('connect', (client) => {
    client.on('error', (error) => {
      clientErrors.push(described(error))
      onError?.(error)
    })
  })
  return { poolErrors, clientErrors }
}

/** Records each db.transaction call into the shared driver log, then runs it unchanged. */
export function spyTransactions(db) {
  const realTransaction = db.transaction.bind(db)
  db.transaction = (...args) => {
    record(driverLog.dbTransaction, new Error('db.transaction'))
    return realTransaction(...args)
  }
}

async function dropBackend(instrumentation, client, statement) {
  if (!instrumentation.terminate) throw new Error('drop requested with no terminate hook set')
  const terminated = await instrumentation.terminate(client.processID)
  const deadline = Date.now() + DROP_WAIT_MS
  while (client._queryable !== false && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, DROP_POLL_MS))
  }
  instrumentation.drops.push({
    client,
    pid: client.processID,
    terminated,
    queryable: client._queryable !== false,
    statement: statement?.slice(0, 60) ?? null,
  })
}

/**
 * Test-only, never in an app: wraps each new client's `query` to record the
 * statement text it sends (below drizzle's logger), and, when fault.mjs's
 * armDrop fires, to terminate that client's backend and wait for the client to
 * see it before sending the statement. Both call forms (callback, promise) pass
 * through unchanged.
 *
 * @param {import('pg').Pool} pool
 */
export function instrumentPool(pool) {
  const instrumentation = {
    wireStatements: [],
    drops: [],
    /** @type {null | ((pid: number) => Promise<boolean>)} set by the check */
    terminate: null,
  }
  pool.on('connect', (client) => {
    const realQuery = client.query.bind(client)
    client.query = (...args) => {
      const [config] = args
      const text = typeof config === 'string' ? config : config?.text
      if (typeof text === 'string') instrumentation.wireStatements.push(text)
      if (!takeDropRequest()) return realQuery(...args)
      const sent = dropBackend(instrumentation, client, text).then(() => realQuery(...args))
      if (typeof args.at(-1) === 'function') {
        sent.catch((error) => args.at(-1)(error))
        return undefined
      }
      return sent
    }
  })
  return instrumentation
}
