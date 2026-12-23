// Better Auth on its own Pool (pool-db.mjs, adapter `transaction: true`): what the
// transaction buys and what the Pool costs. Run by run.sh with
// DRIVER_CHECK_FILE=pool-transaction.test.mjs.
//
// 1. Forced failure in each multi-write flow: fault.mjs throws on the write after
//    the flow's first write. On the Pool nothing may be left behind; the same
//    fault on neon-http (transaction: false) is the control showing the
//    injection really lands after a committed write.
// 2. A dropped connection: one idle pooled backend is terminated, then requests
//    must still succeed. A child process without the `error` listener is the control.
// 3. Session lookup latency, neon-http vs Pool, warm and cold. Local only.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { createAuth, sentResetTokens } from './auth.mjs'
import * as schema from './auth-schema.mjs'
import { Browser } from './client.mjs'
import { armFault, takeFault } from './fault.mjs'
import { FOUND, OK, emailOtpSignIn, migrate, oauthStart, startShim } from './harness.mjs'
import { E2E_DATABASE_URL, createDb } from './neon-db.mjs'
import {
  POOL_APPLICATION_NAME,
  POOL_MAX,
  configureLocalWebSocket,
  createPoolDb,
  placeholderConnectionString,
} from './pool-db.mjs'
import { startWsProxy } from './ws-proxy.mjs'

const RESULTS = new URL('./results-pool-transaction.json', import.meta.url)
const PG_URL = process.env.E2E_PG_URL
const WS_PROXY_PORT = Number(process.env.E2E_WS_PROXY_PORT)
const POOL_URL = placeholderConnectionString(PG_URL)
const PASSWORD = 'driver-check-password-1'
const NEW_PASSWORD = 'driver-check-password-2'
const LATENCY_SAMPLES = 50
const WARM_UP = 5
const P95 = 0.95
const WAIT_MS = 5_000
const POLL_MS = 20

const report = { forcedFailures: [], drop: null, dropWithoutHandler: null, latency: [] }
let shim
let wsProxy
let sql
let poolHandle
const drivers = {}
const LABELS = {
  pool: 'Pool, transaction: true',
  http: 'neon-http control, transaction: false',
}

before(async () => {
  shim = await startShim()
  const http = createDb(schema)
  sql = http.sql
  await migrate(sql)
  wsProxy = await startWsProxy({ port: WS_PROXY_PORT, pgUrl: PG_URL })
  configureLocalWebSocket({ wsProxyPort: WS_PROXY_PORT })
  poolHandle = createPoolDb({ schema, connectionString: POOL_URL })
  drivers.pool = createAuth({ db: poolHandle.db, schema, transaction: true })
  drivers.http = createAuth({ db: http.db, schema })
})

after(async () => {
  report.wsProxy = wsProxy?.stats ?? null
  writeFileSync(RESULTS, `${JSON.stringify(report, null, 2)}\n`)
  await poolHandle?.pool.end()
  await wsProxy?.close()
  shim?.kill()
})

/** Every row Better Auth holds for one address: the user and what hangs off it. */
async function rowsFor(email) {
  const owned = 'user_id IN (SELECT id FROM "user" WHERE email = $1)'
  return {
    user: await sql.query('SELECT * FROM "user" WHERE email = $1 ORDER BY id', [email]),
    account: await sql.query(`SELECT * FROM account WHERE ${owned} ORDER BY id`, [email]),
    session: await sql.query(`SELECT * FROM session WHERE ${owned} ORDER BY id`, [email]),
    verification: await sql.query(
      'SELECT * FROM verification WHERE value IN (SELECT id FROM "user" WHERE email = $1) ORDER BY id',
      [email],
    ),
  }
}

function rowCounts(rows) {
  return Object.fromEntries(Object.entries(rows).map(([table, list]) => [table, list.length]))
}

async function signUp(auth, email) {
  const browser = new Browser(auth)
  const signedUp = await browser.post('/sign-up/email', { email, password: PASSWORD, name: 'Fail' })
  assert.equal(signedUp.status, OK, JSON.stringify(signedUp.json))
  return browser
}

const ok = (response) => response.status === OK
const failed = (response) => !ok(response)
const failedCallback = (response) =>
  response.status !== FOUND || /error/.test(response.location ?? '')

/** A fresh browser's whole OAuth sign-in, for a retry. */
async function oauthAgain(auth, profile) {
  const browser = new Browser(auth)
  return browser.get(await oauthStart(browser, '/sign-in/social', profile))
}

/**
 * Each multi-write flow: `prepare` does the fault-free part and returns the
 * faulted request; `after` names the flow's first write, the fault fires on the
 * write after it, then the same request is retried with no fault. `atomic:
 * false` marks a flow Better Auth runs outside any transaction even with
 * `transaction: true`: there the check asserts the leftover instead of a rollback.
 * Retries must recover on the Pool; on the control they are only recorded.
 */
const FLOWS = [
  {
    name: 'sign-up (user + credential account + session)',
    after: /^insert into "user"/,
    async prepare(auth, email) {
      const browser = new Browser(auth)
      const submitSignUp = () =>
        browser.post('/sign-up/email', { email, password: PASSWORD, name: 'Fail' })
      return { act: submitSignUp, failed, retry: submitSignUp, retried: ok }
    },
  },
  {
    name: 'OAuth new user (user + account)',
    after: /^insert into "user"/,
    async prepare(auth, email) {
      const profile = { id: `idp-${email}`, email, emailVerified: true, name: 'Fail' }
      const browser = new Browser(auth)
      const callback = await oauthStart(browser, '/sign-in/social', profile)
      return {
        act: () => browser.get(callback),
        failed: failedCallback,
        retry: () => oauthAgain(auth, profile),
        retried: (response) => !failedCallback(response),
      }
    },
  },
  {
    name: 'account linking (same-email OAuth sign-in links a new account)',
    // handleOAuthUserInfo calls linkAccount, then the callback creates the
    // session, with no runWithTransaction around either (oauth2/link-account.mjs).
    atomic: false,
    after: /^insert into "account"/,
    async prepare(auth, email) {
      // Implicit linking needs a verified address: an email-code user has one.
      await emailOtpSignIn(new Browser(auth), email)
      const profile = { id: `idp-${email}`, email, emailVerified: true, name: 'Fail' }
      const browser = new Browser(auth)
      const callback = await oauthStart(browser, '/sign-in/social', profile)
      return {
        act: () => browser.get(callback),
        failed: failedCallback,
        retry: () => oauthAgain(auth, profile),
        retried: (response) => !failedCallback(response),
      }
    },
  },
  {
    name: 'password reset (token + sessions + password)',
    // The consume (DELETE ... WHERE id IN (SELECT ...)); an expired-row sweep runs before it.
    after: /^delete from "verification" where "verification"\."id" in/,
    async prepare(auth, email) {
      await signUp(auth, email)
      const browser = new Browser(auth)
      const requested = await browser.post('/request-password-reset', {
        email,
        redirectTo: '/reset',
      })
      assert.equal(requested.status, OK, JSON.stringify(requested.json))
      const token = sentResetTokens.get(email)
      assert.ok(token, 'reset token captured')
      const reset = () => browser.post('/reset-password', { newPassword: NEW_PASSWORD, token })
      return { act: reset, failed, retry: reset, retried: ok }
    },
  },
  {
    name: 'deleteUser (sessions + accounts + user)',
    after: /^delete from "session"/,
    async prepare(auth, email) {
      const browser = await signUp(auth, email)
      const deleteMe = () => browser.post('/delete-user', { password: PASSWORD })
      return { act: deleteMe, failed, retry: deleteMe, retried: ok }
    },
  },
]

describe('forced failure after the first write of each multi-write flow', () => {
  for (const [index, flow] of FLOWS.entries()) {
    for (const key of ['pool', 'http']) {
      const note = key === 'pool' && flow.atomic === false ? ' (no transaction in Better Auth)' : ''
      test(`${flow.name}: ${LABELS[key]}${note}`, async () => {
        const auth = drivers[key]
        const email = `fail-${index}-${key}@example.test`
        const { act, failed: didFail, retry, retried } = await flow.prepare(auth, email)
        const pool = key === 'pool'
        const before = await rowsFor(email)
        armFault(flow.after)
        let response
        let fired
        try {
          response = await act()
        } finally {
          fired = takeFault()
        }
        const afterRows = await rowsFor(email)
        const entry = {
          flow: flow.name,
          driver: LABELS[key],
          status: response.status,
          location: response.location,
          fired,
          rowsBefore: rowCounts(before),
          rowsAfter: rowCounts(afterRows),
          unchanged: JSON.stringify(afterRows) === JSON.stringify(before),
        }
        report.forcedFailures.push(entry)
        assert.ok(fired, 'the fault fired')
        assert.ok(didFail(response), `the request failed (status ${response.status})`)
        if (!pool || flow.atomic === false) {
          assert.equal(fired.inTransaction, false, 'no transaction around this write')
          assert.notDeepEqual(afterRows, before, 'without a transaction the first write stays')
        } else {
          assert.equal(fired.inTransaction, true, 'the fault fired inside a transaction')
          assert.ok(
            fired.earlierWritesInTransaction.some((write) => flow.after.test(write)),
            'the first write ran inside the same transaction',
          )
          assert.deepEqual(afterRows, before, 'nothing left behind: every row as before')
        }
        const again = await retry()
        entry.retry = { status: again.status, location: again.location, recovered: retried(again) }
        if (pool) assert.ok(entry.retry.recovered, `a retry recovers (status ${again.status})`)
      })
    }
  }
})

async function waitFor(condition, what) {
  const deadline = Date.now() + WAIT_MS
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

async function poolBackends() {
  return sql.query(
    'SELECT pid, state FROM pg_stat_activity WHERE application_name = $1 ORDER BY backend_start',
    [POOL_APPLICATION_NAME],
  )
}

describe('a dropped connection', () => {
  test('a terminated idle pooled connection is dropped, and the next requests succeed', async () => {
    const { pool, poolErrors } = poolHandle
    const email = 'drop@example.test'
    const browser = await signUp(drivers.pool, email)
    // Fill the pool, so the dead client sits among live ones.
    const warm = await Promise.all(
      Array.from({ length: POOL_MAX }, () => browser.get('/get-session')),
    )
    assert.ok(warm.every((r) => r.status === OK))
    const backendsBefore = await poolBackends()
    const idle = backendsBefore.filter((b) => b.state === 'idle')
    assert.ok(idle.length >= 1, 'an idle pooled backend')
    const totalBefore = pool.totalCount
    const errorsBefore = poolErrors.length
    const victim = idle[0].pid
    const [{ terminated }] = await sql.query('SELECT pg_terminate_backend($1) AS terminated', [
      victim,
    ])
    assert.equal(terminated, true)
    await waitFor(() => poolErrors.length > errorsBefore, 'the pool error event')
    const totalAfterDrop = pool.totalCount
    // A burst larger than the pool, then one more on its own: every one must succeed.
    const burst = await Promise.all(
      Array.from({ length: POOL_MAX + 1 }, () => browser.get('/get-session')),
    )
    const single = await browser.get('/get-session')
    const backendsAfter = await poolBackends()
    report.drop = {
      poolMax: POOL_MAX,
      backendsBefore: backendsBefore.length,
      idleBefore: idle.length,
      totalBefore,
      totalAfterDrop,
      poolError: poolErrors.at(-1),
      burstStatuses: burst.map((r) => r.status),
      singleStatus: single.status,
      victimStillListed: backendsAfter.some((b) => b.pid === victim),
      backendsAfter: backendsAfter.length,
    }
    assert.equal(totalAfterDrop, totalBefore - 1, 'pg-pool removed the dead client')
    assert.ok(
      burst.every((r) => r.status === OK && r.json?.user?.email === email),
      `burst after the drop: ${burst.map((r) => r.status)}`,
    )
    assert.equal(single.json?.user?.email, email)
    assert.equal(report.drop.victimStillListed, false)
  })

  test('control: the same drop with no pool error listener ends the process', async () => {
    const child = spawn(
      process.execPath,
      [new URL('./drop-no-handler.mjs', import.meta.url).pathname],
      { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const exited = once(child, 'exit')
    await waitFor(() => /^\d+\n/.test(stdout), 'the child backend pid')
    const pid = Number(stdout.trim())
    await sql.query('SELECT pg_terminate_backend($1)', [pid])
    const [code] = await exited
    const firstErrorLine = stderr.split('\n').find((line) => /error/i.test(line)) ?? ''
    report.dropWithoutHandler = { exitCode: code, firstErrorLine: firstErrorLine.trim() }
    assert.notEqual(code, 0, 'the unhandled error event ended the process')
  })
})

function stats(name, samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (q) => sorted[Math.ceil(q * sorted.length) - 1]
  const round = (ms) => Math.round(ms * 100) / 100
  return {
    path: name,
    n: sorted.length,
    medianMs: round(at(0.5)),
    p95Ms: round(at(P95)),
    minMs: round(sorted[0]),
    maxMs: round(sorted.at(-1)),
  }
}

describe('session lookup latency (local only)', () => {
  test(`neon-http vs Pool, warm and cold, ${LATENCY_SAMPLES} lookups each`, async () => {
    const email = 'latency@example.test'
    const browser = await signUp(drivers.pool, email)
    const headers = new Headers({
      cookie: [...browser.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    })
    // No logger and no spies on these instances: only the driver path is timed.
    const httpAuth = () => createAuth({ db: drizzle(neon(E2E_DATABASE_URL), { schema }) })
    const poolAuth = () => {
      const handle = createPoolDb({ schema, connectionString: POOL_URL, observe: false })
      return { handle, auth: createAuth({ db: handle.db, schema, transaction: true }) }
    }
    async function lookup(auth) {
      const start = performance.now()
      const session = await auth.api.getSession({ headers })
      const ms = performance.now() - start
      assert.equal(session?.user.email, email)
      return ms
    }
    async function warmSeries(auth) {
      await auth.$context
      for (let i = 0; i < WARM_UP; i += 1) await lookup(auth)
      const samples = []
      for (let i = 0; i < LATENCY_SAMPLES; i += 1) samples.push(await lookup(auth))
      return samples
    }
    async function coldSeries(make) {
      const samples = []
      for (let i = 0; i < LATENCY_SAMPLES; i += 1) {
        const { auth, handle } = make()
        await auth.$context
        samples.push(await lookup(auth))
        await handle?.pool.end()
      }
      return samples
    }

    report.latency.push(stats('neon-http, warm (one client)', await warmSeries(httpAuth())))
    report.latency.push(
      stats('neon-http, new client per lookup', await coldSeries(() => ({ auth: httpAuth() }))),
    )
    const warmPool = poolAuth()
    report.latency.push(stats('Pool, warm (one pool)', await warmSeries(warmPool.auth)))
    await warmPool.handle.pool.end()
    report.latency.push(stats('Pool, cold (new pool per lookup)', await coldSeries(poolAuth)))
    assert.equal(report.latency.length, 4)
  })
})
