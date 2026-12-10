import { methodNotAllowed } from '@/server/oauth/http'
import { handleRevoke } from '@/server/oauth/revoke-endpoint'

// Thin: the logic and its tests live in src/server/oauth/revoke-endpoint.ts.
// OPTIONS is answered here so Next does not auto-answer it with 204 (no CORS).

export function POST(req: Request): Promise<Response> {
  return handleRevoke(req)
}

export function OPTIONS(): Response {
  return methodNotAllowed('POST')
}
