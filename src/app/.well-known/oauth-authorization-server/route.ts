import { methodNotAllowed } from '@/server/oauth/http'
import { AUTHORIZATION_SERVER_METADATA, metadataResponse } from '@/server/oauth/metadata'

// RFC 8414 authorization server metadata.
// The document is built in src/server/oauth/metadata.ts. OPTIONS is answered
// here so Next does not auto-answer it with 204.

export function GET(): Response {
  return metadataResponse(AUTHORIZATION_SERVER_METADATA)
}

export function OPTIONS(): Response {
  return methodNotAllowed('GET')
}
