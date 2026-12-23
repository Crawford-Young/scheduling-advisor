// The app's own driver path: `neon()` from @neondatabase/serverless and
// `drizzle-orm/neon-http`, exactly as src/db/index.ts builds it. The URL's
// host never resolves; the repo's fetch preload (tests/e2e/support/
// neon-fetch-redirect.mjs, loaded with --import) sends the driver's one fetch
// URL to the repo's Neon shim, which runs each statement on local Postgres.
//
// The wrappers below only OBSERVE: they record each call and its stack, then
// hand the call to the real driver method unchanged, so a call neon-http
// cannot serve still fails exactly as it would in the app. The one exception is
// fault.mjs: an ARMED fault (forced-failure checks only) throws from the logger.
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { observeStatement } from './fault.mjs'

export const E2E_DATABASE_URL = 'postgresql://e2e:e2e@db.neon-e2e.invalid/e2e'

/** Everything the driver was asked to do, for the per-flow evidence. */
export const driverLog = {
  /** `db.transaction(...)` calls: neon-http throws on every one. */
  dbTransaction: [],
  /** `sql.transaction([...])` calls: the HTTP batch behind `db.batch`. */
  httpBatch: [],
  /** Every SQL statement drizzle sent. */
  statements: [],
}

/** The drizzle logger hook both drivers share: count the statement, then let an armed fault fire. */
export function logStatement(query) {
  driverLog.statements.push(query)
  observeStatement(query)
}

export function record(list, error) {
  list.push({ stack: error.stack ?? '' })
}

export function createDb(schema) {
  const sql = neon(E2E_DATABASE_URL)
  const realBatch = sql.transaction.bind(sql)
  sql.transaction = (...args) => {
    record(driverLog.httpBatch, new Error('sql.transaction'))
    return realBatch(...args)
  }
  const db = drizzle(sql, {
    schema,
    logger: { logQuery: logStatement },
  })
  const realTransaction = db.transaction.bind(db)
  db.transaction = (...args) => {
    record(driverLog.dbTransaction, new Error('db.transaction'))
    return realTransaction(...args)
  }
  return { db, sql }
}

/** Counts so a flow can report what it alone caused. */
export function snapshot() {
  return {
    dbTransaction: driverLog.dbTransaction.length,
    httpBatch: driverLog.httpBatch.length,
    statements: driverLog.statements.length,
  }
}

const TRANSACTION_SQL = /^\s*(begin|start transaction|commit|rollback|savepoint|release)\b/i
const ROW_LOCK_SQL = /\bfor (update|share|no key update|key share)\b/i

export function since(before) {
  const statements = driverLog.statements.slice(before.statements)
  return {
    dbTransaction: driverLog.dbTransaction.length - before.dbTransaction,
    httpBatch: driverLog.httpBatch.length - before.httpBatch,
    statements: statements.length,
    transactionStatements: statements.filter((s) => TRANSACTION_SQL.test(s)).length,
    rowLocks: statements.filter((s) => ROW_LOCK_SQL.test(s)).length,
  }
}
