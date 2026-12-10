import { methodNotAllowed } from '@/server/oauth/http'
import { handleRegister } from '@/server/oauth/register-endpoint'

// Thin: the logic and its tests live in src/server/oauth/register-endpoint.ts.
// OPTIONS is answered here so Next does not auto-answer it with 204 (no CORS).

export function POST(req: Request): Promise<Response> {
  return handleRegister(req)
}

export function OPTIONS(): Response {
  return methodNotAllowed('POST')
}
