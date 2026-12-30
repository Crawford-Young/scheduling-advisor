import { refuseAllBut } from '@/server/api-v1/endpoint'
import { getProfile } from '@/server/api-v1/reads'

// GET /api/v1/profile (docs/agents/api-v1.md).

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export function GET(req: Request): Promise<Response> {
  return getProfile(req)
}

export const { POST, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('GET')
