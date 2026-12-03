// Loaded into the e2e dev server via NODE_OPTIONS=--import (playwright.config.ts,
// signed-in mode only). Rewrites the ONE fetch URL the Neon HTTP driver derives
// from the e2e DATABASE_URL (`https://api.neon-e2e.invalid/sql`) to the local
// shim. Every other request passes through untouched. The driver calls the
// global `fetch` at query time, so patching it here needs no app code change.
const from = process.env.E2E_NEON_ENDPOINT
const to = process.env.E2E_NEON_SHIM_URL

if (from && to) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : null
    return originalFetch(url === from ? to : input, init)
  }
}
