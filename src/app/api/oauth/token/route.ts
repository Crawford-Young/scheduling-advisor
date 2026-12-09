import { methodNotAllowed } from '@/server/oauth/http'
import { handleToken } from '@/server/oauth/token-endpoint'

// Thin: the logic and its tests live in src/server/oauth/token-endpoint.ts.
// OPTIONS is answered here so Next does not auto-answer it with 204 (no CORS).

export function POST(req: Request): Promise<Response> {
  return handleToken(req)
}

export function OPTIONS(): Response {
  return methodNotAllowed('POST')
}
