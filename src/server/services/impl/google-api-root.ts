// Where the server-side Google calls go (cybond-specs#44 slice 3b). The e2e
// dev server points them at a fake Google on loopback through
// `E2E_GOOGLE_API_ROOT` (playwright.config.ts, signed-in mode only). Test-only
// by construction: it is read from the process env, which no request can set;
// it is ignored in production; and only a loopback http root is taken, so the
// default is always the real host. Plain server-only module.

export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke'

/** `http://127.0.0.1:<port>/`, nothing else. */
const LOOPBACK_ROOT = /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/

/** The fake Google's root, or null for the real host (the googleapis default). */
export function googleApiRootOverride(): string | null {
  const value = process.env.E2E_GOOGLE_API_ROOT
  if (process.env.NODE_ENV === 'production' || !value || !LOOPBACK_ROOT.test(value)) return null
  return value
}

/** Google's token revoke endpoint, or the fake's when overridden. */
export function googleRevokeUrl(): string {
  const root = googleApiRootOverride()
  return root ? `${root}revoke` : GOOGLE_REVOKE_URL
}
