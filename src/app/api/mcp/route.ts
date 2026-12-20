import { syncAfterRead } from '@/server/google-import/on-read'
import { handleMcp } from '@/server/mcp/endpoint'
import { methodNotAllowed } from '@/server/oauth/http'

// Thin: the logic and its tests live in src/server/mcp/endpoint.ts. OPTIONS
// is answered here so Next does not auto-answer it with 204 (no CORS). GET and
// DELETE are not exported: the server is stateless, so Next answers them 405.
// A schedule read's Google sync is wired here (#412), never in src/server/mcp,
// so no MCP file loads the import: `syncAfterRead` hands it to `after()`.

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export function POST(req: Request): Promise<Response> {
  // Its schedule reads' syncs end their leases at this request's deadline (#407 review).
  const lifetime = { startedMs: Date.now(), maxDurationS: maxDuration }
  return handleMcp(req, { onScheduleRead: (userId) => syncAfterRead(userId, lifetime) })
}

export function OPTIONS(): Response {
  return methodNotAllowed('POST')
}
