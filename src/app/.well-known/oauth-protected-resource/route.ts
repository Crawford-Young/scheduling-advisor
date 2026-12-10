import { methodNotAllowed } from '@/server/oauth/http'
import { PROTECTED_RESOURCE_METADATA, metadataResponse } from '@/server/oauth/metadata'

// RFC 9728 protected resource metadata at the root path.
// The document is built in src/server/oauth/metadata.ts. OPTIONS is answered
// here so Next does not auto-answer it with 204.

export function GET(): Response {
  return metadataResponse(PROTECTED_RESOURCE_METADATA)
}

export function OPTIONS(): Response {
  return methodNotAllowed('GET')
}
