import 'server-only'
import { parseSetCookieHeader, toCookieOptions } from 'better-auth/cookies'
import { cookies, headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { env } from '@/env'
import { LOGIN_PATH, loginPath } from '@/lib/login-callback'
import { logger } from '@/lib/logger'
import { createAuthEngine } from '@/server/auth/engine'
import { createAuthPool } from '@/server/auth/pool'
import type { OpenSession, Session } from '@/server/auth/session'
import type { PasskeyOwner } from '@/server/mfa/passkeys'
import { stepOwed } from '@/server/mfa/state'

// The app's one door to who is signed in (docs/agents/auth-and-google.md).
// Never `'use server'`: sign-in and sign-out are called from inside the
// actions that own them.

const engine = createAuthEngine(createAuthPool(env.AUTH_DATABASE_URL ?? env.DATABASE_URL), logger)

/** A browser's session, and whether its second step is still to pass. */
export interface OpenRead {
  readonly session: OpenSession | null
  readonly pending: boolean
  /** Pending because a reset took the second step away: one has to be set up, not passed. */
  readonly mustSetUp: boolean
}

interface FullRead extends OpenRead {
  readonly setCookies: readonly string[]
}

/** The proxy's answer: `session` is null while the second step is still to pass. */
export interface ProxyRead {
  readonly session: Session | null
  readonly pending: boolean
  readonly setCookies: readonly string[]
}

const NOBODY: FullRead = { session: null, pending: false, mustSetUp: false, setCookies: [] }

async function askForSession(
  requestHeaders: Headers,
  options: { readonly refresh: boolean },
): Promise<FullRead> {
  const { session, setCookies } = await engine.readSession(requestHeaders, options)
  const owed = session === null ? 'nothing' : await stepOwed(session)
  return { session, pending: owed !== 'nothing', mustSetUp: owed === 'set-up', setCookies }
}

/** A database that cannot be asked opens nothing: the person reads as signed out, their cookie kept. */
async function readSession(
  requestHeaders: Headers,
  options: { readonly refresh: boolean },
): Promise<FullRead> {
  try {
    return await askForSession(requestHeaders, options)
  } catch {
    // Nothing is known, so nothing opens. The engine logs its own failures
    // (src/server/auth/engine-log.ts).
    return NOBODY
  }
}

/** What the app may see: a session whose second step is still to pass is nobody. */
function passedSession({ session, pending }: OpenRead): Session | null {
  return session === null || pending ? null : { user: session.user }
}

/**
 * The signed-in person, or null. Read from the database every time and never
 * remembered, so an ended session ends at once everywhere. It never extends a
 * session: a page cannot set the cookie that would go with it (`proxySession`).
 * Someone who still has a second step to pass is null here too, so no page,
 * action or route has to ask (docs/agents/mfa.md).
 */
export async function auth(): Promise<Session | null> {
  return passedSession(await readSession(await headers(), { refresh: false }))
}

/**
 * Whether the session `auth()` answered with still stands. Asked again after a
 * write that must not outlive it, such as a new calendar connection: signing
 * out everywhere can land in between (docs/agents/mfa.md). A database that
 * cannot be asked throws here, so that never reads as signed out.
 */
export async function stillSignedIn(): Promise<boolean> {
  return passedSession(await askForSession(await headers(), { refresh: false })) !== null
}

/**
 * This browser's session even while its second step is still to pass. Only for
 * the sign-in pages, the second step itself and the account-security actions
 * (tests/unit/open-session.test.ts holds the list); everything else is `auth()`.
 */
export async function openSession(): Promise<OpenRead> {
  const { session, pending, mustSetUp } = await readSession(await headers(), { refresh: false })
  return { session, pending, mustSetUp }
}

/** The proxy's read, which also extends the session once a day: it can answer with the cookie. */
export async function proxySession(request: Request): Promise<ProxyRead> {
  const read = await readSession(request.headers, { refresh: true })
  return { session: passedSession(read), pending: read.pending, setCookies: read.setCookies }
}

/** Writes the engine's `Set-Cookie` values to the answer of the running action. */
async function writeCookies(setCookies: readonly string[]): Promise<void> {
  const jar = await cookies()
  for (const line of setCookies) {
    for (const [name, attributes] of parseSetCookieHeader(line)) {
      // `set` encodes the value again, so it is handed over decoded.
      jar.set(name, decodeURIComponent(attributes.value), toCookieOptions(attributes))
    }
  }
}

/** Sends the person to Google, to land on `returnTo` (a path `loginCallbackTarget` has checked). */
export async function signInWithGoogle(returnTo: string): Promise<never> {
  const started = await engine.startGoogleSignIn(await headers(), {
    returnTo,
    errorTo: loginPath(returnTo),
  })
  await writeCookies(started.setCookies)
  redirect(started.url)
}

/**
 * Leaves for Google to add it as a sign-in to the account that is signed in
 * here. `page` is where the answer lands, with `?error=` when it is refused.
 * The caller has asked for a recent proof (`securityActor`).
 */
export async function startGoogleLink(page: string): Promise<never> {
  const started = await engine.startGoogleLink(await headers(), page)
  await writeCookies(started.setCookies)
  redirect(started.url)
}

/** Google's answer to `signInWithGoogle`: a session and their page, or /login with an error. */
export function handleGoogleCallback(request: Request): Promise<Response> {
  return engine.handleCallback(request)
}

/**
 * Opens a session for the owner of a passkey that src/server/mfa/passkeys.ts
 * has just checked. False when that passkey was removed since.
 */
export async function openPasskeySession(owner: PasskeyOwner): Promise<boolean> {
  const setCookies = await engine.openPasskeySession(await headers(), owner)
  if (setCookies === null) return false
  await writeCookies(setCookies)
  return true
}

/**
 * Opens a session for whoever holds an address, making the account when nobody
 * does. Only after `spendSignInCode` (src/server/auth/sign-in-code.ts) accepted
 * a code for that address. False, and nothing changed, when the account has to
 * sign in with Google. A second step is still to pass afterwards.
 */
export async function openEmailSession(email: string): Promise<boolean> {
  const setCookies = await engine.openEmailSession(await headers(), email)
  if (setCookies === null) return false
  await writeCookies(setCookies)
  return true
}

/** Ends the session on the server and in this browser, then shows the sign-in page. */
export async function signOut(): Promise<never> {
  await writeCookies(await engine.signOut(await headers()))
  redirect(LOGIN_PATH)
}
