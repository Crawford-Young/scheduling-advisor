import { methodNotAllowed } from '@/server/oauth/http'
import { handleSiteBlocking } from '@/server/site-blocking/endpoint'

// Thin: the logic and its tests live in src/server/site-blocking/endpoint.ts.
// OPTIONS is answered here so Next does not auto-answer it with 204: no CORS
// is granted, since the extension's own host permission lets it read this.

export function GET(req: Request): Promise<Response> {
  return handleSiteBlocking(req)
}

export function OPTIONS(): Response {
  return methodNotAllowed('GET')
}
