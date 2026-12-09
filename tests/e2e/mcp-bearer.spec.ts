import { test, expect, type APIResponse } from '@playwright/test'

// cybond-specs#37: /api/mcp is a machine endpoint. A missing or bad bearer gets
// an OAuth 401 with a WWW-Authenticate challenge the client can act on, never
// the proxy's /login redirect a browser page would get. Signed out and needing
// no database: neither request reaches a token lookup (a token without the
// `cyb_at_` prefix is refused before one). The signed-in suite covers a
// well-formed unknown token, which does reach the database.
const HTTP_UNAUTHORIZED = 401
const LIST_TOOLS = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
const MCP_HEADERS = { accept: 'application/json, text/event-stream' }

function expectNoLoginRedirect(response: APIResponse): void {
  expect(response.status()).toBe(HTTP_UNAUTHORIZED)
  expect(response.headers()['location']).toBeUndefined()
}

test('/api/mcp with no bearer answers 401 naming the resource metadata', async ({ request }) => {
  const response = await request.post('/api/mcp', {
    headers: MCP_HEADERS,
    data: LIST_TOOLS,
    maxRedirects: 0,
  })
  expectNoLoginRedirect(response)
  expect(response.headers()['www-authenticate']).toMatch(
    /^Bearer resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/api\/mcp"$/,
  )
})

test('/api/mcp with an invalid bearer answers 401 invalid_token', async ({ request }) => {
  const response = await request.post('/api/mcp', {
    headers: { ...MCP_HEADERS, authorization: 'Bearer not-a-cybond-token' },
    data: LIST_TOOLS,
    maxRedirects: 0,
  })
  expectNoLoginRedirect(response)
  const challenge = response.headers()['www-authenticate'] ?? ''
  expect(challenge).toMatch(/^Bearer /)
  expect(challenge).toContain('error="invalid_token"')
  expect(challenge).toContain('resource_metadata=')
})
