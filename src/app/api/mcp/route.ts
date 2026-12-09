import { handleMcp } from '@/server/mcp/endpoint'
import { methodNotAllowed } from '@/server/oauth/http'

// Thin: the logic and its tests live in src/server/mcp/endpoint.ts. OPTIONS
// is answered here so Next does not auto-answer it with 204 (no CORS). GET and
// DELETE are not exported: the server is stateless, so Next answers them 405.

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export function POST(req: Request): Promise<Response> {
  return handleMcp(req)
}

export function OPTIONS(): Response {
  return methodNotAllowed('POST')
}
