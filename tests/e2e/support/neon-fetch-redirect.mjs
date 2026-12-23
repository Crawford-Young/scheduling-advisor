// Loaded into the e2e dev server via NODE_OPTIONS=--import (playwright.config.ts,
// signed-in mode only). Sends two exact addresses to their local stand-ins and
// lets every other request through untouched, so neither needs an app code change:
//   the ONE fetch URL the Neon HTTP driver derives from the e2e DATABASE_URL
//   (`https://api.neon-e2e.invalid/sql`), to the local shim;
//   Google's token endpoint, to the fake Google, for the sign-in's code.
// Both callers use the global `fetch` at call time.
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const googleRoot = process.env.E2E_GOOGLE_API_ROOT
const standIns = new Map()
if (process.env.E2E_NEON_ENDPOINT && process.env.E2E_NEON_SHIM_URL) {
  standIns.set(process.env.E2E_NEON_ENDPOINT, process.env.E2E_NEON_SHIM_URL)
}
if (googleRoot) standIns.set(GOOGLE_TOKEN_URL, new URL('token', googleRoot).href)

if (standIns.size > 0) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : null
    return originalFetch(standIns.get(url) ?? input, init)
  }
}
