// Loaded after neon-fetch-redirect.mjs into a spawned script
// (tests/integration/session-sharing-count.pg.test.ts): every batch the Neon
// driver sends loses its read-only header, so the transaction opens writable.
const READ_ONLY_HEADER = 'neon-batch-read-only'

const send = globalThis.fetch
globalThis.fetch = (input, init) => {
  const headers = new Headers(init?.headers)
  if (headers.has(READ_ONLY_HEADER)) process.stderr.write('opened writable\n')
  headers.delete(READ_ONLY_HEADER)
  return send(input, { ...init, headers: Object.fromEntries(headers) })
}
