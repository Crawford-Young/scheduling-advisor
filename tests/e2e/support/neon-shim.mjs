// Local stand-in for Neon's HTTP `/sql` endpoint, backed by a real Postgres
// (E2E_PG_URL). Speaks the protocol @neondatabase/serverless 1.x uses for
// `neon()` queries and `sql.transaction()` batches: rows come back as arrays of
// Postgres TEXT output and the driver parses them by `dataTypeID`, exactly as
// against Neon. Plain HTTP on loopback; started by playwright.config.ts, which
// passes both variables (the port has no default here: e2e-config.ts owns it).
import http from 'node:http'
import pg from 'pg'
import { assertDisposableDatabaseUrl } from './disposable-database.mjs'

const PG_URL = process.env.E2E_PG_URL
const PORT = Number(process.env.E2E_NEON_SHIM_PORT)
const MAX_BODY_BYTES = 10 * 1024 * 1024
const ERROR_FIELDS = [
  'severity',
  'code',
  'detail',
  'hint',
  'position',
  'internalPosition',
  'internalQuery',
  'where',
  'schema',
  'table',
  'column',
  'dataType',
  'constraint',
  'file',
  'line',
  'routine',
]

// Refuse before the pool exists, so a non-disposable URL is never connected to.
try {
  assertDisposableDatabaseUrl(PG_URL)
} catch (error) {
  process.stderr.write(`neon-shim: ${error.message}\n`)
  process.exit(1)
}
if (!Number.isInteger(PORT) || PORT <= 0) {
  process.stderr.write('neon-shim: E2E_NEON_SHIM_PORT must be set to a port number\n')
  process.exit(1)
}

// JIT off on every connection: the "All in series" occurrences UPDATE plans at a
// cost in the millions, so Postgres JIT-compiles ~3,300 functions for it, 20 s or
// more on a CI runner, and only while the table statistics say so (#936).
const pool = new pg.Pool({ connectionString: PG_URL, max: 10, options: '-c jit=off' })
// Keep Postgres text output: the driver does its own type parsing.
const rawTypes = { getTypeParser: () => (value) => value }

function shapeResult(result) {
  return {
    fields: (result.fields ?? []).map((f) => ({
      name: f.name,
      tableID: f.tableID,
      columnID: f.columnID,
      dataTypeID: f.dataTypeID,
      dataTypeSize: f.dataTypeSize,
      dataTypeModifier: f.dataTypeModifier,
      format: 'text',
    })),
    rows: result.rows ?? [],
    rowCount: result.rowCount ?? 0,
    command: result.command ?? null,
    rowAsArray: true,
  }
}

// How often each session token was looked up (the Auth.js adapter's session and
// user join, bound to the token), for signed-in/session-read.spec.ts. Counted
// per token, so specs running in parallel never add to each other's numbers.
const SESSION_READ = /from "sessions" inner join "users"/i
const sessionReads = new Map()

function countSessionRead(query, params) {
  if (!SESSION_READ.test(query)) return
  const token = params?.[0]
  sessionReads.set(token, (sessionReads.get(token) ?? 0) + 1)
}

// Always the extended protocol, even with no params: like Neon's HTTP endpoint
// it runs ONE statement per request, so a multi-statement string (a migration
// missing a `--> statement-breakpoint`) errors here as it would in production.
function runQuery(client, { query, params }) {
  countSessionRead(query, params)
  return client.query({
    text: query,
    values: params ?? [],
    rowMode: 'array',
    types: rawTypes,
    queryMode: 'extended',
  })
}

function isolationClause(level) {
  // Header values are camel case, e.g. "RepeatableRead".
  return level ? ` ISOLATION LEVEL ${level.replace(/([a-z])([A-Z])/g, '$1 $2').toUpperCase()}` : ''
}

async function handleSql(headers, payload) {
  const client = await pool.connect()
  try {
    if (!Array.isArray(payload.queries)) return shapeResult(await runQuery(client, payload))
    // drizzle's neon-http `db.batch` (the goal writes, src/server/goal-writes.ts)
    // arrives here as one { queries } request: all or nothing, as
    // tests/e2e/signed-in/goals-batch.spec.ts proves. Neon-Batch-Deferrable is
    // ignored: the app never asks for a deferrable transaction.
    const readOnly = headers['neon-batch-read-only'] === 'true' ? ' READ ONLY' : ''
    await client.query(`BEGIN${isolationClause(headers['neon-batch-isolation-level'])}${readOnly}`)
    try {
      const results = []
      for (const query of payload.queries) results.push(shapeResult(await runQuery(client, query)))
      await client.query('COMMIT')
      return { results }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    }
  } finally {
    client.release()
  }
}

const server = http.createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true })
  if (req.method === 'GET' && req.url?.startsWith('/session-reads?')) {
    const token = new URL(req.url, 'http://127.0.0.1').searchParams.get('token')
    return send(200, { count: sessionReads.get(token) ?? 0 })
  }
  if (req.method !== 'POST' || !req.url?.startsWith('/sql'))
    return send(404, { message: 'not found' })

  const chunks = []
  let size = 0
  req.on('data', (chunk) => {
    size += chunk.length
    if (size > MAX_BODY_BYTES) req.destroy()
    else chunks.push(chunk)
  })
  req.on('end', async () => {
    let payload
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return send(400, { message: 'invalid json' })
    }
    try {
      send(200, await handleSql(req.headers, payload))
    } catch (error) {
      // Same error body shape as Neon, so the driver raises a NeonDbError
      // carrying `code` (e.g. 23505 for a unique violation).
      const body = { message: error.message }
      for (const key of ERROR_FIELDS) if (error[key] !== undefined) body[key] = error[key]
      send(400, body)
    }
  })
})

// Fail fast with a readable message when the database is unreachable, rather
// than letting Playwright wait out its webServer timeout.
try {
  await pool.query('SELECT 1')
} catch (error) {
  process.stderr.write(`neon-shim: cannot reach E2E_PG_URL (${error.message})\n`)
  process.exit(1)
}

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`neon-shim listening on http://127.0.0.1:${PORT}\n`)
})
