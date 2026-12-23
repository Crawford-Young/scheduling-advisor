import type { BrowserContext } from '@playwright/test'
import { FAKE_GOOGLE_API_ROOT } from './e2e-config'
import { FAKE_GOOGLE_ACCOUNT_COOKIE } from './fake-google.mjs'

const GOOGLE_CONSENT = 'https://accounts.google.com/o/oauth2/v2/auth**'

/** The Google account this browser is signed in to from here on. */
export async function useGoogleAccount(context: BrowserContext, account: string): Promise<void> {
  await context.addCookies([
    { name: FAKE_GOOGLE_ACCOUNT_COOKIE, value: account, url: FAKE_GOOGLE_API_ROOT },
  ])
}

/** Sends this browser's visits to Google's consent page to the fake Google. */
export async function visitFakeGoogle(context: BrowserContext): Promise<void> {
  await context.route(GOOGLE_CONSENT, (route) => {
    const consent = new URL('authorize', FAKE_GOOGLE_API_ROOT)
    consent.search = new URL(route.request().url()).search
    return route.fulfill({ status: 302, headers: { location: consent.href } })
  })
}
