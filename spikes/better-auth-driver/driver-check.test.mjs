// Better Auth on drizzle neon-http, every flow end to end through auth.handler.
// Run by run.sh, which starts nothing itself: this file spawns the repo's Neon
// shim over the disposable Postgres in E2E_PG_URL, applies the generated
// migration through the driver, then drives each flow and records what the
// driver was asked to do. Results land in results.json for the report.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { WebAuthnEmulator } from 'nid-webauthn-emulator'
import { generate } from 'otplib'
import { BASE_URL, MOCK_PROVIDER_ID, createAuth, mockProfiles, sentCodes } from './auth.mjs'
import * as schema from './auth-schema.mjs'
import { Browser } from './client.mjs'
import { createDb, driverLog, since, snapshot } from './neon-db.mjs'

const SHIM_PORT = Number(process.env.E2E_NEON_SHIM_PORT)
const HEALTH_URL = `http://127.0.0.1:${SHIM_PORT}/health`
const HEALTH_ATTEMPTS = 100
const HEALTH_INTERVAL_MS = 100
const OK = 200
const FOUND = 302
const MIGRATION = new URL('./drizzle/0000_better_auth.sql', import.meta.url)
// DRIVER_CHECK_TRANSACTION=true runs every flow with the adapter's
// `transaction: true`: the control that shows which flows reach db.transaction.
const TRANSACTION_MODE = process.env.DRIVER_CHECK_TRANSACTION === 'true'
const RESULTS = new URL(
  TRANSACTION_MODE ? './results-transaction.json' : './results.json',
  import.meta.url,
)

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

async function healthy() {
  try {
    return (await fetch(HEALTH_URL)).ok
  } catch {
    return false
  }
}

async function startShim() {
  if (await healthy()) throw new Error(`port ${SHIM_PORT} is taken`)
  const child = spawn(
    process.execPath,
    [new URL('./support/neon-shim.mjs', import.meta.url).pathname],
    {
      env: process.env,
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  )
  for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`neon-shim exited with ${child.exitCode}`)
    if (await healthy()) return child
    await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS))
  }
  child.kill()
  throw new Error('neon-shim never answered')
}

/** Wipes the disposable database and applies the migration, statement by statement, over neon-http. */
async function migrate() {
  await sql.query('DROP SCHEMA IF EXISTS public CASCADE')
  await sql.query('CREATE SCHEMA public')
  const statements = readFileSync(MIGRATION, 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const statement of statements) await sql.query(statement)
}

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

async function emailOtpSignIn(browser, email) {
  const sent = await browser.post('/email-otp/send-verification-otp', { email, type: 'sign-in' })
  assert.equal(sent.status, OK, JSON.stringify(sent.json))
  const otp = sentCodes.get(email)
  assert.match(otp ?? '', /^\d{6}$/)
  const signedIn = await browser.post('/sign-in/email-otp', { email, otp })
  assert.equal(signedIn.status, OK, JSON.stringify(signedIn.json))
  return signedIn.json
}

/** Starts an OAuth redirect (sign-in or link) and finishes it at the callback as the mock provider. */
async function oauthRoundTrip(browser, startPath, profile) {
  const start = await browser.post(startPath, { provider: MOCK_PROVIDER_ID, callbackURL: '/after' })
  assert.equal(start.status, OK, JSON.stringify(start.json))
  const state = new URL(start.json.url).searchParams.get('state')
  assert.ok(state, 'authorization URL carries state')
  const code = `code-${profile.id}-${Math.random().toString(36).slice(2)}`
  mockProfiles.set(code, profile)
  const callback = await browser.get(
    `/callback/${MOCK_PROVIDER_ID}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
  )
  assert.equal(callback.status, FOUND, `callback status ${callback.status}`)
  assert.ok(!/error/.test(callback.location ?? ''), `callback redirected to ${callback.location}`)
  return callback
}

async function sessionUser(browser) {
  const session = await browser.get('/get-session')
  assert.equal(session.status, OK)
  return session.json?.user ?? null
}

async function userRow(email) {
  const rows = await sql.query('SELECT * FROM "user" WHERE email = $1', [email])
  return rows[0] ?? null
}

before(async () => {
  shim = await startShim()
  ;({ db, sql } = createDb(schema))
  await migrate()
  auth = createAuth({ db, schema, transaction: TRANSACTION_MODE ? true : undefined })
})

after(async () => {
  writeFileSync(
    RESULTS,
    `${JSON.stringify({ results, driverLog: { ...driverLog, statements: driverLog.statements.length } }, null, 2)}\n`,
  )
  shim?.kill()
})

describe(`Better Auth on drizzle neon-http (${TRANSACTION_MODE ? 'transaction: true' : 'default adapter options'})`, () => {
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
      const other = createAuth({ db, schema, transaction: TRANSACTION_MODE ? true : undefined })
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

  test('no flow asked neon-http for a transaction, a batch or a row lock', () => {
    for (const r of results) {
      assert.equal(r.dbTransaction, 0, `${r.flow}: db.transaction`)
      assert.equal(r.httpBatch, 0, `${r.flow}: sql.transaction batch`)
      assert.equal(r.transactionStatements, 0, `${r.flow}: BEGIN/COMMIT statement`)
      assert.equal(r.rowLocks, 0, `${r.flow}: SELECT ... FOR UPDATE`)
    }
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
