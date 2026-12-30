import { API_ROUTES } from '@/lib/api-v1/contract'
import {
  refusalResponse,
  serveQuery,
  serveQueryWrite,
  serveWrite,
  writtenResponse,
} from '@/server/api-v1/endpoint'
import {
  createAppEventFor,
  deleteAppEventFor,
  editAppEventFor,
  getSeriesDeletePreviewFor,
} from '@/server/core/app-calendar-writes'

// The calendar writes of `/api/v1` and the read that goes before one
// (docs/agents/api-v1.md). A plain server-only module, never 'use server'.

export function postEvent(req: Request): Promise<Response> {
  const route = API_ROUTES.createEvent
  return serveWrite(req, route.body, async (userId, body) => {
    const result = await createAppEventFor(userId, body)
    return 'data' in result ? writtenResponse(route, result.data) : refusalResponse(result)
  })
}

export function patchEvent(req: Request, eventId: string): Promise<Response> {
  const route = API_ROUTES.editEvent
  return serveWrite(req, route.body, async (userId, body) => {
    const result = await editAppEventFor(userId, eventId, body)
    return 'data' in result ? writtenResponse(route, result.data) : refusalResponse(result)
  })
}

export function deleteEvent(req: Request, eventId: string): Promise<Response> {
  const route = API_ROUTES.deleteEvent
  return serveQueryWrite(req, route.query, async (userId, query) => {
    const result = await deleteAppEventFor(userId, eventId, query)
    return 'data' in result ? writtenResponse(route, result.data) : refusalResponse(result)
  })
}

export function getSeriesDeletePreview(req: Request, eventId: string): Promise<Response> {
  return serveQuery(req, API_ROUTES.getSeriesDeletePreview, (userId) =>
    getSeriesDeletePreviewFor(userId, eventId),
  )
}
