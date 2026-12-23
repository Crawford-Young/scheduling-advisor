// Better Auth on its own Pool (adapter `transaction: true`): what the transaction
// buys and what the Pool costs. Run by run.sh with
// DRIVER_CHECK_FILE=pool-transaction.test.mjs. DRIVER_CHECK_POOL picks the Pool:
// `neon` (default; pool-db.mjs, neon-serverless through the local WebSocket
// proxy) or `pg` (pg-auth-db.mjs, node-postgres with attachDatabasePool).
//
// 1. Forced failure in each multi-write flow: fault.mjs throws on the write after
//    the flow's first write. On the Pool nothing may be left behind; the same
//    fault on neon-http (transaction: false) is the control showing the
//    injection really lands after a committed write.
// 2. Linking that fails partway: Better Auth links outside any transaction, so
//    the check pins that a retry of the same linking recovers, on both drivers.
// 3. Dropped connections: an idle pooled backend terminated, then a backend
//    terminated in the middle of a transaction; requests after each must
//    succeed. Child processes with fewer error listeners are the controls.
// 4. Session lookup latency, neon-http vs the Pool, warm and cold. Local only.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { MOCK_PROVIDER_ID, createAuth, sentResetTokens } from './auth.mjs'
import * as schema from './auth-schema.mjs'
import { Browser } from './client.mjs'
import { armDrop, armFault, takeFault } from './fault.mjs'
import {
  FOUND,
  OK,
  emailOtpSignIn,
  migrate,
  oauthStart,
  sessionUser,
  startShim,
} from './harness.mjs'
import { E2E_DATABASE_URL, createDb } from './neon-db.mjs'
import { createPgPoolDb } from './pg-pool-db.mjs'
import { POOL_APPLICATION_NAME, POOL_MAX } from './pool-common.mjs'
import { configureLocalWebSocket, createPoolDb, placeholderConnectionString } from './pool-db.mjs'
import { startWsProxy } from './ws-proxy.mjs'

const PG = process.env.DRIVER_CHECK_POOL === 'pg'
const POOL_NAME = PG ? 'pg Pool' : 'neon Pool'
const RESULTS = new URL(
  PG ? './results-pool-transaction-pg.json' : './results-pool-transaction.json',
  import.meta.url,
)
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

const report = {
  pool: POOL_NAME,
  forcedFailures: [],
  linkingRetries: [],
  drop: null,
  midTransactionDrop: null,
  dropControls: [],
  latency: [],
}
let shim
let wsProxy
let sql
/** { db, pool, poolErrors, clientErrors, instrumentation } for Better Auth's Pool. */
let poolHandle
const drivers = {}
const LABELS = {
  pool: `${POOL_NAME}, transaction: true`,
  http: 'neon-http control, transaction: false',
}

/** A new Pool of the same kind with no logger or spies, for the latency series. */
function unobservedPool() {
  return PG
    ? createPgPoolDb({ schema, connectionString: PG_URL, observe: false })
    : createPoolDb({ schema, connectionString: POOL_URL, observe: false })
}

before(async () => {
  shim = await startShim()
  const http = createDb(schema)
  sql = http.sql
  await migrate(sql)
  if (PG) {
    poolHandle = await import('./pg-auth-db.mjs')
  } else {
    wsProxy = await startWsProxy({ port: WS_PROXY_PORT, pgUrl: PG_URL })
    configureLocalWebSocket({ wsProxyPort: WS_PROXY_PORT })
    poolHandle = createPoolDb({ schema, connectionString: POOL_URL })
  }
  // The mid-transaction drop kills the backend from outside, over neon-http.
  poolHandle.instrumentation.terminate = async (pid) => {
    const [{ terminated }] = await sql.query('SELECT pg_terminate_backend($1) AS terminated', [pid])
    return terminated
  }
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

/** Runs `act` with a fault armed, and returns its response with what the fault did. */
async function withFault(arm, after, act) {
  arm(after)
  let response
  let fired
  try {
    response = await act()
  } finally {
    fired = takeFault()
  }
  return { response, fired }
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
    name: 'change-password, revoking other sessions (sessions + password + new session)',
    // update-user.mjs changePassword: deleteUserSessions, updateAccount, createSession.
    after: /^delete from "session"/,
    async prepare(auth, email) {
      const browser = await signUp(auth, email)
      const other = new Browser(auth)
      const signedIn = await other.post('/sign-in/email', { email, password: PASSWORD })
      assert.equal(signedIn.status, OK, JSON.stringify(signedIn.json))
      const change = () =>
        browser.post('/change-password', {
          currentPassword: PASSWORD,
          newPassword: NEW_PASSWORD,
          revokeOtherSessions: true,
        })
      return { act: change, failed, retry: change, retried: ok }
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
        const { response, fired } = await withFault(armFault, flow.after, act)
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

const mockAccounts = (rows) => rows.account.filter((a) => a.provider_id === MOCK_PROVIDER_ID)

describe('linking that fails partway recovers on a retry (Better Auth links outside a transaction)', () => {
  for (const key of ['pool', 'http']) {
    test(`implicit link, failing after the account insert, then a retry: ${LABELS[key]}`, async () => {
      const auth = drivers[key]
      const email = `relink-implicit-${key}@example.test`
      await emailOtpSignIn(new Browser(auth), email)
      const before = await rowsFor(email)
      const userId = before.user[0].id
      const profile = { id: `idp-${email}`, email, emailVerified: true, name: 'Relink' }
      const browser = new Browser(auth)
      const callback = await oauthStart(browser, '/sign-in/social', profile)
      const { response, fired } = await withFault(armFault, /^insert into "account"/, () =>
        browser.get(callback),
      )
      const afterFailure = await rowsFor(email)
      const retryBrowser = new Browser(auth)
      const retried = await retryBrowser.get(
        await oauthStart(retryBrowser, '/sign-in/social', profile),
      )
      const signedInAs = (await sessionUser(retryBrowser))?.id
      const final = await rowsFor(email)
      report.linkingRetries.push({
        link: 'implicit (same-email social sign-in)',
        driver: LABELS[key],
        fired,
        failure: { status: response.status, location: response.location },
        rowsAfterFailure: rowCounts(afterFailure),
        retry: { status: retried.status, location: retried.location },
        rowsAfterRetry: rowCounts(final),
      })
      assert.ok(fired, 'the fault fired')
      assert.equal(fired.inTransaction, false)
      assert.ok(failedCallback(response), `the link failed (${response.location})`)
      assert.equal(mockAccounts(afterFailure).length, 1, 'the account insert stayed')
      assert.equal(afterFailure.session.length, before.session.length, 'no session from it')
      assert.ok(!failedCallback(retried), `the retry signed in (${retried.location})`)
      assert.equal(signedInAs, userId, 'as the existing user')
      assert.equal(final.user.length, 1, 'no second user')
      assert.equal(mockAccounts(final).length, 1, 'still one linked account')
    })

    test(`explicit /link-social, failing at the account insert, then a retry: ${LABELS[key]}`, async () => {
      const auth = drivers[key]
      const email = `relink-explicit-${key}@example.test`
      const browser = new Browser(auth)
      await emailOtpSignIn(browser, email)
      const profile = { id: `idp-second-${email}`, email, emailVerified: true, name: 'Relink' }
      const callback = await oauthStart(browser, '/link-social', profile)
      // The callback's writes: the OAuth state's consume (by identifier), then the account insert.
      const { response, fired } = await withFault(
        armFault,
        /^delete from "verification" where "verification"\."identifier" =/,
        () => browser.get(callback),
      )
      const afterFailure = await rowsFor(email)
      const retried = await browser.get(await oauthStart(browser, '/link-social', profile))
      const listed = await browser.get('/list-accounts')
      const final = await rowsFor(email)
      report.linkingRetries.push({
        link: 'explicit (/link-social)',
        driver: LABELS[key],
        fired,
        failure: { status: response.status, location: response.location },
        rowsAfterFailure: rowCounts(afterFailure),
        retry: { status: retried.status, location: retried.location },
        rowsAfterRetry: rowCounts(final),
      })
      assert.ok(fired, 'the fault fired')
      assert.match(fired.statement, /^insert into "account"/)
      assert.ok(failedCallback(response), `the link failed (${response.location})`)
      assert.equal(mockAccounts(afterFailure).length, 0, 'nothing linked')
      assert.ok(!failedCallback(retried), `the retry linked (${retried.location})`)
      assert.equal(listed.status, OK)
      assert.deepEqual(
        listed.json.filter((a) => a.providerId === MOCK_PROVIDER_ID).map((a) => a.accountId),
        [profile.id],
      )
    })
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

describe('dropped connections', () => {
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

  test('a backend dropped mid-transaction leaves nothing behind and its client is not reused', async () => {
    const { pool, clientErrors, instrumentation } = poolHandle
    const email = 'mid-transaction-drop@example.test'
    const browser = new Browser(drivers.pool)
    const signUpOnce = () =>
      browser.post('/sign-up/email', { email, password: PASSWORD, name: 'Drop' })
    const before = await rowsFor(email)
    const clientErrorsBefore = clientErrors.length
    const dropsBefore = instrumentation.drops.length
    // The drop lands on the sign-up transaction's second write, after its user insert.
    const { response, fired } = await withFault(armDrop, /^insert into "user"/, signUpOnce)
    const afterRows = await rowsFor(email)
    const dropped = instrumentation.drops[dropsBefore]
    const backendsAfterDrop = await poolBackends()
    const retried = await signUpOnce()
    const session = await browser.get('/get-session')
    const burst = await Promise.all(
      Array.from({ length: POOL_MAX + 1 }, () => browser.get('/get-session')),
    )
    const deadClientInPool = dropped ? pool._clients.includes(dropped.client) : null
    const deadClientIdle = dropped
      ? pool._idle.some((item) => item.client === dropped.client)
      : null
    report.midTransactionDrop = {
      fired,
      dropped: dropped && {
        pid: dropped.pid,
        terminated: dropped.terminated,
        queryableAfterDrop: dropped.queryable,
        statement: dropped.statement,
      },
      clientError: clientErrors.at(-1) ?? null,
      clientErrorsAdded: clientErrors.length - clientErrorsBefore,
      status: response.status,
      rowsBefore: rowCounts(before),
      rowsAfter: rowCounts(afterRows),
      victimListedAfterDrop: dropped ? backendsAfterDrop.some((b) => b.pid === dropped.pid) : null,
      deadClientInPool,
      deadClientIdle,
      totalCountAfter: pool.totalCount,
      retryStatus: retried.status,
      sessionEmail: session.json?.user?.email ?? null,
      burstStatuses: burst.map((r) => r.status),
    }
    assert.ok(fired, 'the drop was triggered')
    assert.equal(fired.inTransaction, true, 'inside the sign-up transaction')
    assert.ok(dropped, 'a pooled client lost its backend')
    assert.equal(dropped.terminated, true)
    assert.equal(dropped.queryable, false, 'the client saw its connection die')
    assert.ok(clientErrors.length > clientErrorsBefore, 'the client error event was handled')
    assert.ok(failed(response), `the request failed (status ${response.status})`)
    assert.deepEqual(afterRows, before, 'nothing left behind: every row as before')
    assert.equal(report.midTransactionDrop.victimListedAfterDrop, false)
    assert.equal(deadClientInPool, false, 'the dead client left the pool')
    assert.equal(deadClientIdle, false, 'and was never handed back as idle')
    assert.equal(retried.status, OK, JSON.stringify(retried.json))
    assert.equal(report.midTransactionDrop.sessionEmail, email)
    assert.ok(
      burst.every((r) => r.status === OK),
      `burst after the drop: ${burst.map((r) => r.status)}`,
    )
  })

  // Each control is a child process (drop-control.mjs) holding a connection
  // whose backend the parent terminates. Exit 0 means it survived.
  const CONTROLS = [
    {
      name: 'an idle connection with no error listener at all',
      control: 'idle-no-listener',
      survives: false,
    },
    {
      name: 'a checked-out connection with only the pool error listener',
      control: 'checked-out-pool-listener',
      survives: false,
    },
    {
      name: 'a checked-out connection with the per-client listener too (handlePoolErrors)',
      control: 'checked-out-guarded',
      survives: true,
    },
  ]
  for (const { name, control, survives } of CONTROLS) {
    test(`control: ${name} ${survives ? 'survives the drop' : 'ends the process'}`, async () => {
      const child = spawn(
        process.execPath,
        [new URL('./drop-control.mjs', import.meta.url).pathname],
        {
          env: { ...process.env, DROP_CONTROL_POOL: PG ? 'pg' : 'neon', DROP_CONTROL: control },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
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
      report.dropControls.push({ control, exitCode: code, firstErrorLine: firstErrorLine.trim() })
      if (survives) assert.equal(code, 0, `the process survived (stderr: ${firstErrorLine})`)
      else assert.notEqual(code, 0, 'the unhandled error event ended the process')
    })
  }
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
  test(`neon-http vs ${POOL_NAME}, warm and cold, ${LATENCY_SAMPLES} lookups each`, async () => {
    const email = 'latency@example.test'
    const browser = await signUp(drivers.pool, email)
    const headers = new Headers({
      cookie: [...browser.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    })
    // No logger and no spies on these instances: only the driver path is timed.
    const httpAuth = () => createAuth({ db: drizzle(neon(E2E_DATABASE_URL), { schema }) })
    const poolAuth = () => {
      const handle = unobservedPool()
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
    report.latency.push(stats(`${POOL_NAME}, warm (one pool)`, await warmSeries(warmPool.auth)))
    await warmPool.handle.pool.end()
    report.latency.push(
      stats(`${POOL_NAME}, cold (new pool per lookup)`, await coldSeries(poolAuth)),
    )
    assert.equal(report.latency.length, 4)
  })
})
