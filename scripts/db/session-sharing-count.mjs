/* eslint-disable no-console -- CLI run by the Session sharing count workflow; stdout is its output. */
// Counts upcoming sessions of Google-linked series that share less than their series.
// Reads only: one read-only transaction, which the database refuses to write in and the
// batch itself checks for.
// Prints a fixed set of counts (1 to 4 as "under 5"), or one fixed line and a non-zero
// exit: the log is public, so never a row's values, the connection string or the
// database's error text.
// Env: DATABASE_URL (required, never printed).
// The statements and the printed lines live in ./session-sharing-count-query.mjs.
import { neon } from '@neondatabase/serverless'
import { STATEMENTS, countLines } from './session-sharing-count-query.mjs'

async function main() {
  const sql = neon(process.env.DATABASE_URL ?? '')
  const results = await sql.transaction(
    STATEMENTS.map((text) => sql.query(text)),
    { readOnly: true },
  )
  console.log(countLines(results.at(-1)[0]).join('\n'))
}

main().catch(() => {
  console.error('Failed: nothing was counted.')
  process.exitCode = 1
})
