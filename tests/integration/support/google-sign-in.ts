// A browser and a pretend Google for the sign-in engine's suites. Only the one
// server-to-server call is answered here (Google's token endpoint); the
// engine, its cookies, its state check and Postgres are all real.

import type { AuthEngine } from '@/server/auth/engine'

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const ORIGIN = 'http://localhost:3000'
export const CALLBACK_PATH = '/api/auth/callback/google'

/** What Google's id token says of the person who signed in. */
export interface GooglePerson {
  readonly sub: string
  readonly email: string
  readonly email_verified: boolean
  readonly name?: string
  readonly picture?: string
}

/** A browser's cookies for this site. */
export class Browser {
  readonly cookies = new Map<string, string>()

  constructor(readonly userAgent?: string) {}

  take(setCookies: readonly string[]): void {
    for (const line of setCookies) {
      const [pair = '', ...attributes] = line.split(';')
      const at = pair.indexOf('=')
      const name = pair.slice(0, at)
      const ended = attributes.some((attribute) => /^\s*max-age=0$/i.test(attribute))
      if (ended) this.cookies.delete(name)
      else this.cookies.set(name, pair.slice(at + 1))
    }
  }

  headers(): Headers {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    return new Headers({
      ...(cookie ? { cookie } : {}),
      ...(this.userAgent === undefined ? {} : { 'user-agent': this.userAgent }),
    })
  }
}

const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

function idToken(person: GooglePerson): string {
  const seconds = Math.floor(Date.now() / 1000)
  const claims = {
    iss: 'https://accounts.google.com',
    aud: 'integration-google-id',
    iat: seconds,
    exp: seconds + 3600,
    ...person,
  }
  return `${part({ alg: 'none' })}.${part(claims)}.`
}

/** Answers the engine's next exchange of a code, then puts the fetch before it back. */
function answerTokenExchange(person: GooglePerson): void {
  const before = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url !== TOKEN_ENDPOINT) return before(input, init)
    globalThis.fetch = before
    return Response.json({
      access_token: 'google-access',
      refresh_token: 'google-refresh',
      expires_in: 3599,
      scope: 'openid email profile',
      token_type: 'Bearer',
      id_token: idToken(person),
    })
  }
}

/** The whole trip: the sign-in button, Google's consent, and back to the callback. */
export async function signInWithGoogle(
  engine: AuthEngine,
  person: GooglePerson,
  browser: Browser = new Browser(),
): Promise<Response> {
  const started = await engine.startGoogleSignIn(browser.headers(), {
    returnTo: '/calendar',
    errorTo: '/login',
  })
  browser.take(started.setCookies)
  const state = new URL(started.url).searchParams.get('state') ?? ''
  return returnFromGoogle(engine, browser, new URLSearchParams({ code: 'code', state }), person)
}

/** Google's redirect back, with whatever query it carries. */
export async function returnFromGoogle(
  engine: AuthEngine,
  browser: Browser,
  query: URLSearchParams,
  person: GooglePerson,
): Promise<Response> {
  const before = globalThis.fetch
  answerTokenExchange(person)
  try {
    const answer = await engine.handleCallback(
      new Request(`${ORIGIN}${CALLBACK_PATH}?${query.toString()}`, { headers: browser.headers() }),
    )
    browser.take(answer.headers.getSetCookie())
    return answer
  } finally {
    globalThis.fetch = before
  }
}
