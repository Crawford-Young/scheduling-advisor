import 'server-only'
import { parseSetCookieHeader, toCookieOptions } from 'better-auth/cookies'
import { cookies, headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { env } from '@/env'
import { LOGIN_PATH, loginPath } from '@/lib/login-callback'
import { logger } from '@/lib/logger'
import { createAuthEngine, type SessionRead } from '@/server/auth/engine'
import { createAuthPool } from '@/server/auth/pool'
import type { Session } from '@/server/auth/session'

// The app's one door to who is signed in (docs/agents/auth-and-google.md).
// Never `'use server'`: sign-in and sign-out are called from inside the
// actions that own them.

const engine = createAuthEngine(createAuthPool(env.AUTH_DATABASE_URL ?? env.DATABASE_URL), logger)

const NOBODY: SessionRead = { session: null, setCookies: [] }

/** A database that cannot be asked opens nothing: the person reads as signed out, their cookie kept. */
async function readSession(
  requestHeaders: Headers,
  options: { readonly refresh: boolean },
): Promise<SessionRead> {
  try {
    return await engine.readSession(requestHeaders, options)
  } catch {
    // The engine has logged it (src/server/auth/engine-log.ts).
    return NOBODY
  }
}

/**
 * The signed-in person, or null. Read from the database every time and never
 * remembered, so an ended session ends at once everywhere. It never extends a
 * session: a page cannot set the cookie that would go with it (`proxySession`).
 */
export async function auth(): Promise<Session | null> {
  const { session } = await readSession(await headers(), { refresh: false })
  return session
}

/** The proxy's read, which also extends the session once a day: it can answer with the cookie. */
export function proxySession(request: Request): Promise<SessionRead> {
  return readSession(request.headers, { refresh: true })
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

/** Google's answer to `signInWithGoogle`: a session and their page, or /login with an error. */
export function handleGoogleCallback(request: Request): Promise<Response> {
  return engine.handleCallback(request)
}

/** Ends the session on the server and in this browser, then shows the sign-in page. */
export async function signOut(): Promise<never> {
  await writeCookies(await engine.signOut(await headers()))
  redirect(LOGIN_PATH)
}
