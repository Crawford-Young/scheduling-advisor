// What both check files share: the repo's Neon shim as a child process, the
// migration over neon-http, and the browser steps of the email-code and OAuth flows.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { MOCK_PROVIDER_ID, mockProfiles, sentCodes } from './auth.mjs'

const SHIM_PORT = Number(process.env.E2E_NEON_SHIM_PORT)
const HEALTH_URL = `http://127.0.0.1:${SHIM_PORT}/health`
const HEALTH_ATTEMPTS = 100
const HEALTH_INTERVAL_MS = 100
export const OK = 200
export const FOUND = 302
const MIGRATION = new URL('./drizzle/0000_better_auth.sql', import.meta.url)

async function healthy() {
  try {
    return (await fetch(HEALTH_URL)).ok
  } catch {
    return false
  }
}

export async function startShim() {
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
export async function migrate(sql) {
  await sql.query('DROP SCHEMA IF EXISTS public CASCADE')
  await sql.query('CREATE SCHEMA public')
  const statements = readFileSync(MIGRATION, 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const statement of statements) await sql.query(statement)
}

export async function emailOtpSignIn(browser, email) {
  const sent = await browser.post('/email-otp/send-verification-otp', { email, type: 'sign-in' })
  assert.equal(sent.status, OK, JSON.stringify(sent.json))
  const otp = sentCodes.get(email)
  assert.match(otp ?? '', /^\d{6}$/)
  const signedIn = await browser.post('/sign-in/email-otp', { email, otp })
  assert.equal(signedIn.status, OK, JSON.stringify(signedIn.json))
  return signedIn.json
}

/**
 * Starts an OAuth redirect (sign-in or link) and returns the callback path the
 * mock provider would send the browser to, with that profile behind its code.
 */
export async function oauthStart(browser, startPath, profile) {
  const start = await browser.post(startPath, { provider: MOCK_PROVIDER_ID, callbackURL: '/after' })
  assert.equal(start.status, OK, JSON.stringify(start.json))
  const state = new URL(start.json.url).searchParams.get('state')
  assert.ok(state, 'authorization URL carries state')
  const code = `code-${profile.id}-${Math.random().toString(36).slice(2)}`
  mockProfiles.set(code, profile)
  return `/callback/${MOCK_PROVIDER_ID}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`
}

/** Starts an OAuth redirect and finishes it at the callback as the mock provider. */
export async function oauthRoundTrip(browser, startPath, profile) {
  const callback = await browser.get(await oauthStart(browser, startPath, profile))
  assert.equal(callback.status, FOUND, `callback status ${callback.status}`)
  assert.ok(!/error/.test(callback.location ?? ''), `callback redirected to ${callback.location}`)
  return callback
}

export async function sessionUser(browser) {
  const session = await browser.get('/get-session')
  assert.equal(session.status, OK)
  return session.json?.user ?? null
}
