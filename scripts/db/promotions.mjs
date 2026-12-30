/* eslint-disable no-console -- CLI the owner runs to schedule deals; stdout is its output. */
// Schedules token deals (cybond-specs#21): list, create, end. A dry run unless --apply.
// Env: DATABASE_URL (required, never printed; never pass it as an argument).
// Run: node --env-file=<file holding DATABASE_URL> scripts/db/promotions.mjs --help
// Pure parts (argument parsing, the printed lines) live in ./promotion-args.mjs.
import { neon } from '@neondatabase/serverless'
import { errorCause } from './migration-state.mjs'
import { USAGE, describePromotion, parseCommand } from './promotion-args.mjs'

const url = process.env.DATABASE_URL ?? ''

// `grants` counts every grant given: a deleted account leaves its own as a row in
// deleted_account_grants. A deal is ended, never deleted; both tables refuse it.
const COLUMNS = `p.id, p.kind, p.code, p.label, p.tokens, p.starts_at AS "startsAt",
  p.ends_at AS "endsAt", p.max_grants AS "maxGrants",
  ((SELECT count(*) FROM promotion_grants g WHERE g.promotion_id = p.id) +
   (SELECT count(*) FROM deleted_account_grants k WHERE k.promotion_id = p.id))::int AS grants`

/** @param {ReturnType<typeof neon>} sql */
async function list(sql, now) {
  const rows = await sql.query(`SELECT ${COLUMNS} FROM promotions p ORDER BY p.starts_at, p.id`)
  console.log(`Deals (${rows.length}):${rows.length === 0 ? ' none' : ''}`)
  for (const row of rows) console.log(`  ${describePromotion(row, now)}`)
}

/** @param {ReturnType<typeof neon>} sql */
async function create(sql, { apply, promotion }, now) {
  if (promotion.code !== null) {
    const taken = await sql.query('SELECT 1 FROM promotions WHERE lower(code) = lower($1)', [
      promotion.code,
    ])
    if (taken.length > 0) throw new Error('a deal with this code already exists (any case)')
  }
  if (promotion.kind === 'signup') {
    const [{ n }] = await sql.query(
      `SELECT count(*)::int AS n FROM promotions
       WHERE kind = 'signup' AND starts_at < $2 AND ends_at > $1`,
      [promotion.startsAt, promotion.endsAt],
    )
    if (n > 0) console.log(`Note: overlaps ${n} other signup deal(s); a new account gets each.`)
  }
  if (!apply) {
    console.log(`Dry run, nothing written. Would create:\n  ${describePromotion(promotion, now)}`)
    console.log('Run again with --apply to create it.')
    return
  }
  const [row] = await sql.query(
    `INSERT INTO promotions (kind, code, label, tokens, starts_at, ends_at, max_grants)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, kind, code, label, tokens, starts_at AS "startsAt", ends_at AS "endsAt",
       max_grants AS "maxGrants", 0 AS grants`,
    [
      promotion.kind,
      promotion.code,
      promotion.label,
      promotion.tokens,
      promotion.startsAt,
      promotion.endsAt,
      promotion.maxGrants,
    ],
  )
  console.log(`Created:\n  ${describePromotion(row, now)}`)
}

/** @param {ReturnType<typeof neon>} sql */
async function end(sql, { apply, id }, now) {
  const [row] = await sql.query(`SELECT ${COLUMNS} FROM promotions p WHERE p.id = $1`, [id])
  if (!row) throw new Error('no deal has that id (see list)')
  if (new Date(row.endsAt) <= now) {
    console.log(`Already ended, nothing to do:\n  ${describePromotion(row, now)}`)
    return
  }
  if (!apply) {
    console.log(`Dry run, nothing written. Would end now:\n  ${describePromotion(row, now)}`)
    console.log('Run again with --apply to end it.')
    return
  }
  // A scheduled deal also gets its start moved into the past: ends_at must stay after it.
  const [ended] = await sql.query(
    `UPDATE promotions p
     SET starts_at = LEAST(p.starts_at, now() - interval '1 millisecond'), ends_at = now()
     WHERE p.id = $1 AND p.ends_at > now()
     RETURNING ${COLUMNS}`,
    [id],
  )
  if (!ended) {
    console.log('It ended on its own meanwhile, nothing written.')
    return
  }
  console.log(`Ended:\n  ${describePromotion(ended, new Date())}`)
}

async function main() {
  const now = new Date()
  const command = parseCommand(process.argv.slice(2), now)
  if (command.command === 'help') {
    console.log(USAGE)
    return
  }
  if (!url) throw new Error('DATABASE_URL is not set')
  const sql = neon(url)
  if (command.command === 'list') await list(sql, now)
  else if (command.command === 'create') await create(sql, command, now)
  else await end(sql, command, now)
}

main().catch((error) => {
  console.error(`Failed: ${errorCause(error, url)}`)
  process.exitCode = 1
})
