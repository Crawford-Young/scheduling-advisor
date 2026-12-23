// Better Auth on drizzle neon-http, every flow end to end through auth.handler.
// Run by run.sh, which starts nothing itself: this file spawns the repo's Neon
// shim over the disposable Postgres in E2E_PG_URL, applies the generated
// migration through the driver, then drives each flow and records what the
// driver was asked to do. Results land in results.json for the report.
//
// DRIVER_CHECK_DRIVER=pool gives Better Auth its own transactional connection
// instead (pool-db.mjs: neon-serverless Pool, adapter `transaction: true`)
// through the local WebSocket proxy. The checks' own reads and the migration
// stay on neon-http, as the rest of the app would. Results: results-pool.json.
//
// DRIVER_CHECK_DRIVER=pg does the same on node-postgres: pg-auth-db.mjs, the
// module-scope `pg` Pool under `drizzle-orm/node-postgres` with Vercel's
// attachDatabasePool, straight to the local database. Results: results-pg.json.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { WebAuthnEmulator } from 'nid-webauthn-emulator'
import { generate } from 'otplib'
import { BASE_URL, MOCK_PROVIDER_ID, createAuth, sentCodes } from './auth.mjs'
import * as schema from './auth-schema.mjs'
import { Browser } from './client.mjs'
import { OK, emailOtpSignIn, migrate, oauthRoundTrip, sessionUser, startShim } from './harness.mjs'
import { createDb, driverLog, since, snapshot } from './neon-db.mjs'
import { configureLocalWebSocket, createPoolDb, placeholderConnectionString } from './pool-db.mjs'
import { startWsProxy } from './ws-proxy.mjs'

const NEON_POOL_MODE = process.env.DRIVER_CHECK_DRIVER === 'pool'
const PG_POOL_MODE = process.env.DRIVER_CHECK_DRIVER === 'pg'
const POOL_MODE = NEON_POOL_MODE || PG_POOL_MODE
// DRIVER_CHECK_TRANSACTION=true runs every flow on neon-http with the adapter's
// `transaction: true`: the control that shows which flows reach db.transaction.
const TRANSACTION_MODE = POOL_MODE || process.env.DRIVER_CHECK_TRANSACTION === 'true'
const RESULTS = new URL(
  PG_POOL_MODE
    ? './results-pg.json'
    : NEON_POOL_MODE
      ? './results-pool.json'
      : TRANSACTION_MODE
        ? './results-transaction.json'
        : './results.json',
  import.meta.url,
)
const WS_PROXY_PORT = Number(process.env.E2E_WS_PROXY_PORT)
const MODE_LABEL = PG_POOL_MODE
  ? 'its own node-postgres Pool with attachDatabasePool, transaction: true'
  : NEON_POOL_MODE
    ? 'its own neon-serverless Pool, transaction: true'
    : `drizzle neon-http (${TRANSACTION_MODE ? 'transaction: true' : 'default adapter options'})`
// Session-level state a transaction-mode pooler (Neon's pooled address) cannot
// carry from one transaction to the next: SET/RESET, LISTEN/NOTIFY, named
// prepared statements, DISCARD, session advisory locks and set_config.
const SESSION_LEVEL_SQL =
  /^\s*(set|reset|listen|unlisten|notify|discard|prepare|deallocate)\b|pg_(try_)?advisory|set_config/i

const ALICE = 'alice@example.test'
const BOB = 'bob@example.test'
const CAROL = 'carol@example.test'
const DAVE = 'dave@example.test'
const PASSWORD = 'driver-check-password-1'
const RACE_ROUNDS = 3

const results = []
let shim
let auth
let db
let sql
/** The drizzle instance Better Auth runs on: the Pool's in pool mode, else neon-http's. */
let authDb
let wsProxy
let pool
/** pg mode: every statement text the pooled clients sent, below drizzle's logger. */
let wireStatements = null

/** Runs one flow, recording whether it passed and what it asked of the driver. */
async function flow(name, body) {
  const before = snapshot()
  let error = null
  try {
    await body()
  } catch (caught) {
    error = caught
  }
  results.push({ flow: name, ok: error === null, error: error?.message ?? null, ...since(before) })
  if (error) throw error
}

async function userRow(email) {
  const rows = await sql.query('SELECT * FROM "user" WHERE email = $1', [email])
  return rows[0] ?? null
}

before(async () => {
  shim = await startShim()
  ;({ db, sql } = createDb(schema))
  await migrate(sql)
  authDb = db
  if (PG_POOL_MODE) {
    const authPool = await import('./pg-auth-db.mjs')
    authDb = authPool.db
    pool = authPool.pool
    wireStatements = authPool.instrumentation.wireStatements
  }
  if (NEON_POOL_MODE) {
    wsProxy = await startWsProxy({ port: WS_PROXY_PORT, pgUrl: process.env.E2E_PG_URL })
    configureLocalWebSocket({ wsProxyPort: WS_PROXY_PORT })
    ;({ db: authDb, pool } = createPoolDb({
      schema,
      connectionString: placeholderConnectionString(process.env.E2E_PG_URL),
    }))
  }
  auth = createAuth({ db: authDb, schema, transaction: TRANSACTION_MODE ? true : undefined })
})

after(async () => {
  writeFileSync(
    RESULTS,
    `${JSON.stringify(
      {
        results,
        driverLog: { ...driverLog, statements: driverLog.statements.length },
        wireStatements: wireStatements?.length ?? null,
        wsProxy: wsProxy?.stats ?? null,
      },
      null,
      2,
    )}\n`,
  )
  await pool?.end()
  await wsProxy?.close()
  shim?.kill()
})

describe(`Better Auth on ${MODE_LABEL}`, () => {
  const alice = () => browsers.alice
  const browsers = {}

  test('email-code sign-in creates the user and a session', async () => {
    await flow('email-code sign-in', async () => {
      browsers.alice = new Browser(auth)
      const signedIn = await emailOtpSignIn(alice(), ALICE)
      assert.equal(signedIn.user.email, ALICE)
      assert.ok(await userRow(ALICE), 'user row written')
      assert.equal((await sessionUser(alice()))?.email, ALICE)
    })
  })

  test('social sign-in with a mocked provider creates the user and the account', async () => {
    await flow('social sign-in (mock OAuth provider)', async () => {
      browsers.bob = new Browser(auth)
      await oauthRoundTrip(browsers.bob, '/sign-in/social', {
        id: 'idp-bob',
        email: BOB,
        emailVerified: true,
        name: 'Bob',
      })
      const user = await sessionUser(browsers.bob)
      assert.equal(user?.email, BOB)
      const accounts = await sql.query(
        'SELECT provider_id, account_id FROM account WHERE user_id = $1',
        [user.id],
      )
      assert.deepEqual(accounts, [{ provider_id: MOCK_PROVIDER_ID, account_id: 'idp-bob' }])
    })
  })

  test('account linking: implicit on a same-email social sign-in, explicit via /link-social', async () => {
    await flow('account linking', async () => {
      const aliceId = (await userRow(ALICE)).id
      const fresh = new Browser(auth)
      await oauthRoundTrip(fresh, '/sign-in/social', {
        id: 'idp-alice',
        email: ALICE,
        emailVerified: true,
        name: 'Alice',
      })
      assert.equal(
        (await sessionUser(fresh))?.id,
        aliceId,
        'implicit link signs in to the existing user',
      )
      await oauthRoundTrip(alice(), '/link-social', {
        id: 'idp-alice-second',
        email: ALICE,
        emailVerified: true,
        name: 'Alice',
      })
      const listed = await alice().get('/list-accounts')
      assert.equal(listed.status, OK)
      const linked = listed.json.map((a) => a.accountId).sort()
      assert.deepEqual(linked, ['idp-alice', 'idp-alice-second'])
      assert.equal(
        (await sql.query('SELECT count(*)::int AS n FROM "user" WHERE email = $1', [ALICE]))[0].n,
        1,
      )
    })
  })

  const emulator = new WebAuthnEmulator()

  test('passkey register (emulated authenticator)', async () => {
    await flow('passkey register', async () => {
      const options = await alice().get('/passkey/generate-register-options')
      assert.equal(options.status, OK, JSON.stringify(options.json))
      const response = emulator.createJSON(BASE_URL, options.json)
      const verified = await alice().post('/passkey/verify-registration', {
        response,
        name: 'emulator',
      })
      assert.equal(verified.status, OK, JSON.stringify(verified.json))
      const rows = await sql.query('SELECT credential_id, counter FROM passkey')
      assert.equal(rows.length, 1)
      assert.equal(rows[0].credential_id, response.id)
    })
  })

  test('passkey verify: a signed-out browser signs in with the passkey', async () => {
    await flow('passkey verify (sign-in)', async () => {
      const fresh = new Browser(auth)
      const options = await fresh.get('/passkey/generate-authenticate-options')
      assert.equal(options.status, OK, JSON.stringify(options.json))
      const response = emulator.getJSON(BASE_URL, options.json)
      const verified = await fresh.post('/passkey/verify-authentication', { response })
      assert.equal(verified.status, OK, JSON.stringify(verified.json))
      assert.equal((await sessionUser(fresh))?.email, ALICE)
      const [row] = await sql.query('SELECT counter FROM passkey')
      assert.ok(row.counter > 0, 'sign counter persisted')
    })
  })

  test('update-user changes the name, and the session sees it', async () => {
    await flow('update-user', async () => {
      const updated = await alice().post('/update-user', { name: 'Alice Updated' })
      assert.equal(updated.status, OK, JSON.stringify(updated.json))
      assert.equal((await userRow(ALICE)).name, 'Alice Updated')
      const session = await alice().get('/get-session')
      assert.equal(session.json?.user?.name, 'Alice Updated')
    })
  })

  const totp = { secret: null, backupCodes: [] }

  test('TOTP enable and verify, then a password sign-in passes the TOTP challenge', async () => {
    await flow('TOTP enable + verify', async () => {
      browsers.carol = new Browser(auth)
      const signedUp = await browsers.carol.post('/sign-up/email', {
        email: CAROL,
        password: PASSWORD,
        name: 'Carol',
      })
      assert.equal(signedUp.status, OK, JSON.stringify(signedUp.json))
      const enabled = await browsers.carol.post('/two-factor/enable', { password: PASSWORD })
      assert.equal(enabled.status, OK, JSON.stringify(enabled.json))
      totp.secret = new URL(enabled.json.totpURI).searchParams.get('secret')
      totp.backupCodes = enabled.json.backupCodes
      assert.ok(totp.secret)
      const confirm = await browsers.carol.post('/two-factor/verify-totp', {
        code: await generate({ secret: totp.secret }),
      })
      assert.equal(confirm.status, OK, JSON.stringify(confirm.json))
      assert.equal((await userRow(CAROL)).two_factor_enabled, true)

      const fresh = new Browser(auth)
      const challenged = await fresh.post('/sign-in/email', { email: CAROL, password: PASSWORD })
      assert.equal(challenged.status, OK)
      assert.equal(challenged.json.twoFactorRedirect, true)
      assert.equal(await sessionUser(fresh), null, 'no session before the second factor')
      const passed = await fresh.post('/two-factor/verify-totp', {
        code: await generate({ secret: totp.secret }),
      })
      assert.equal(passed.status, OK, JSON.stringify(passed.json))
      assert.equal((await sessionUser(fresh))?.email, CAROL)
    })
  })

  test('recovery codes: one signs in once, a replay fails, regeneration works', async () => {
    await flow('recovery codes', async () => {
      assert.ok(totp.backupCodes.length > 0)
      const [code] = totp.backupCodes
      const first = new Browser(auth)
      assert.equal(
        (await first.post('/sign-in/email', { email: CAROL, password: PASSWORD })).json
          .twoFactorRedirect,
        true,
      )
      const used = await first.post('/two-factor/verify-backup-code', { code })
      assert.equal(used.status, OK, JSON.stringify(used.json))
      assert.equal((await sessionUser(first))?.email, CAROL)

      const replay = new Browser(auth)
      assert.equal(
        (await replay.post('/sign-in/email', { email: CAROL, password: PASSWORD })).json
          .twoFactorRedirect,
        true,
      )
      const replayed = await replay.post('/two-factor/verify-backup-code', { code })
      assert.notEqual(replayed.status, OK, 'a used recovery code is refused')
      assert.equal(await sessionUser(replay), null)

      const regenerated = await browsers.carol.post('/two-factor/generate-backup-codes', {
        password: PASSWORD,
      })
      assert.equal(regenerated.status, OK, JSON.stringify(regenerated.json))
      assert.ok(regenerated.json.backupCodes.length > 0)
      assert.notDeepEqual(regenerated.json.backupCodes, totp.backupCodes)
      totp.backupCodes = regenerated.json.backupCodes
    })
  })

  // Without a transaction, single use rests on one-statement writes: the
  // verification row is taken by DELETE ... RETURNING and the backup-code list
  // by a compare-and-set UPDATE. Two auth instances stand in for two server
  // instances (each has its own in-process OTP lock), racing the same code.
  test('single use holds when two server instances race the same code', async () => {
    await flow('race: one code, two instances', async () => {
      const other = createAuth({
        db: authDb,
        schema,
        transaction: TRANSACTION_MODE ? true : undefined,
      })
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const [a, b] = [new Browser(auth), new Browser(other)]
        const sent = await a.post('/email-otp/send-verification-otp', {
          email: ALICE,
          type: 'sign-in',
        })
        assert.equal(sent.status, OK)
        const otp = sentCodes.get(ALICE)
        const raced = await Promise.all(
          [a, b].map((x) => x.post('/sign-in/email-otp', { email: ALICE, otp })),
        )
        assert.equal(
          raced.filter((r) => r.status === OK).length,
          1,
          `OTP round ${round}: ${raced.map((r) => r.status)}`,
        )

        const [c, d] = [new Browser(auth), new Browser(other)]
        for (const x of [c, d]) {
          const challenged = await x.post('/sign-in/email', { email: CAROL, password: PASSWORD })
          assert.equal(challenged.json?.twoFactorRedirect, true)
        }
        const code = totp.backupCodes[round]
        const used = await Promise.all(
          [c, d].map((x) => x.post('/two-factor/verify-backup-code', { code })),
        )
        assert.equal(
          used.filter((r) => r.status === OK).length,
          1,
          `backup round ${round}: ${used.map((r) => r.status)}`,
        )
      }
    })
  })

  test('session lookup: get-session, list-sessions, and sign-out revokes', async () => {
    await flow('session lookup', async () => {
      assert.equal((await sessionUser(browsers.alice))?.email, ALICE)
      assert.equal((await sessionUser(browsers.bob))?.email, BOB)
      const listed = await browsers.alice.get('/list-sessions')
      assert.equal(listed.status, OK)
      assert.ok(listed.json.length >= 2, 'alice holds the OTP, link and passkey sessions')
      const signedOut = await browsers.bob.post('/sign-out')
      assert.equal(signedOut.status, OK)
      assert.equal(await sessionUser(browsers.bob), null)
    })
  })

  // Sign-up (TOTP flow), the OAuth user create and the verification consume are
  // runWithTransaction sites, so in pool mode those flows must open real transactions.
  const mustTransact = [
    'email-code sign-in',
    'social sign-in (mock OAuth provider)',
    'TOTP enable + verify',
  ]

  const counterCheck = POOL_MODE
    ? 'every db.transaction ran as one BEGIN ... COMMIT on the Pool, and no batch'
    : 'no flow asked neon-http for a transaction, a batch or a row lock'
  test(counterCheck, () => {
    for (const r of results) {
      if (POOL_MODE) {
        assert.equal(r.httpBatch, 0, `${r.flow}: sql.transaction batch`)
        assert.equal(
          r.transactionStatements,
          2 * r.dbTransaction,
          `${r.flow}: one BEGIN + one COMMIT per transaction`,
        )
        if (mustTransact.includes(r.flow))
          assert.ok(r.dbTransaction > 0, `${r.flow}: db.transaction`)
        continue
      }
      assert.equal(r.dbTransaction, 0, `${r.flow}: db.transaction`)
      assert.equal(r.httpBatch, 0, `${r.flow}: sql.transaction batch`)
      assert.equal(r.transactionStatements, 0, `${r.flow}: BEGIN/COMMIT statement`)
      assert.equal(r.rowLocks, 0, `${r.flow}: SELECT ... FOR UPDATE`)
    }
  })

  test('no flow sent session-level SQL (SET, LISTEN, prepared statements, advisory locks)', () => {
    const sent = [...driverLog.statements, ...(wireStatements ?? [])]
    assert.ok(driverLog.statements.length > 0, 'statements were logged')
    if (PG_POOL_MODE) assert.ok(wireStatements.length > 0, 'pooled client statements were seen')
    assert.deepEqual(
      sent.filter((statement) => SESSION_LEVEL_SQL.test(statement)),
      [],
    )
  })
})

describe('probe: the same adapter with transaction: true', () => {
  test('sign-up calls db.transaction and neon-http refuses it', async () => {
    const probeAuth = createAuth({ db, schema, transaction: true })
    const before = snapshot()
    let caught = null
    try {
      await probeAuth.api.signUpEmail({ body: { email: DAVE, password: PASSWORD, name: 'Dave' } })
    } catch (error) {
      caught = error
    }
    const delta = since(before)
    const callStack = driverLog.dbTransaction.at(-1)?.stack ?? ''
    results.push({
      flow: 'probe: sign-up with transaction: true',
      ok: caught === null,
      error: caught?.message ?? null,
      errorStack: caught?.stack ?? null,
      callStack,
      ...delta,
    })
    assert.ok(caught, 'sign-up fails')
    assert.match(caught.message, /No transactions support in neon-http driver/)
    assert.equal(delta.dbTransaction, 1)
    assert.equal(await userRow(DAVE), null, 'nothing was written')
  })
})
