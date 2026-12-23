// Controls for the dropped-connection checks, each run as a child process. It
// prints the pid of the backend it holds, then waits; the parent terminates
// that backend. Exit 0 means the process survived the drop.
//
// DROP_CONTROL_POOL: `pg` (node-postgres) or `neon` (neon-serverless via the proxy).
// DROP_CONTROL:
// - idle-no-listener: an idle pooled connection, no error listener at all.
// - checked-out-pool-listener: a checked-out connection inside an open
//   transaction, with only the pool's `error` listener.
// - checked-out-guarded: the same with handlePoolErrors (pool + per-client listener).
import { Pool as NeonPool } from '@neondatabase/serverless'
import pg from 'pg'
import { handlePoolErrors } from './pool-common.mjs'
import { configureLocalWebSocket, placeholderConnectionString } from './pool-db.mjs'

const SURVIVE_MS = 3_000
const control = process.env.DROP_CONTROL

function makePool() {
  if (process.env.DROP_CONTROL_POOL === 'pg') {
    return new pg.Pool({ connectionString: process.env.E2E_PG_URL, max: 1 })
  }
  configureLocalWebSocket({ wsProxyPort: Number(process.env.E2E_WS_PROXY_PORT) })
  return new NeonPool({
    connectionString: placeholderConnectionString(process.env.E2E_PG_URL),
    max: 1,
  })
}

const pool = makePool()
let pid
if (control === 'idle-no-listener') {
  const { rows } = await pool.query('SELECT pg_backend_pid() AS pid')
  pid = rows[0].pid
} else if (control === 'checked-out-pool-listener' || control === 'checked-out-guarded') {
  if (control === 'checked-out-guarded') handlePoolErrors(pool)
  else pool.on('error', () => {})
  const client = await pool.connect()
  await client.query('BEGIN')
  const { rows } = await client.query('SELECT pg_backend_pid() AS pid')
  pid = rows[0].pid
} else {
  throw new Error(`unknown DROP_CONTROL: ${control}`)
}
process.stdout.write(`${pid}\n`)
setTimeout(() => process.exit(0), SURVIVE_MS)
