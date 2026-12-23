// Control for the dropped-connection check, run as a child process: the same
// Pool with NO `error` listener. It prints its idle backend's pid, then waits;
// the parent terminates that backend. Exit 0 means the process survived; the
// expected result is an unhandled 'error' event ending it.
import { Pool } from '@neondatabase/serverless'
import { configureLocalWebSocket, placeholderConnectionString } from './pool-db.mjs'

const SURVIVE_MS = 5_000

configureLocalWebSocket({ wsProxyPort: Number(process.env.E2E_WS_PROXY_PORT) })
const pool = new Pool({
  connectionString: placeholderConnectionString(process.env.E2E_PG_URL),
  max: 1,
})
const { rows } = await pool.query('SELECT pg_backend_pid() AS pid')
process.stdout.write(`${rows[0].pid}\n`)
setTimeout(() => process.exit(0), SURVIVE_MS)
