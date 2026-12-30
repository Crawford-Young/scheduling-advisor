import { refuseAllBut } from '@/server/api-v1/endpoint'
import { getSchedule } from '@/server/api-v1/reads'

// GET /api/v1/schedule (docs/agents/api-v1.md).

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export function GET(req: Request): Promise<Response> {
  return getSchedule(req, { startedMs: Date.now(), maxDurationS: maxDuration })
}

export const { POST, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('GET')
