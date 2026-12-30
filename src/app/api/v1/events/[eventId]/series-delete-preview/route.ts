import { getSeriesDeletePreview } from '@/server/api-v1/calendar-writes'
import { refuseAllBut } from '@/server/api-v1/endpoint'

// GET /api/v1/events/{eventId}/series-delete-preview (docs/agents/api-v1.md).

interface PreviewRoute {
  readonly params: Promise<{ readonly eventId: string }>
}

/** Seconds one request may run: a stuck call cannot hold a function open. */
export const maxDuration = 30

export async function GET(req: Request, { params }: PreviewRoute): Promise<Response> {
  return getSeriesDeletePreview(req, (await params).eventId)
}

export const { POST, PUT, PATCH, DELETE, OPTIONS } = refuseAllBut('GET')
