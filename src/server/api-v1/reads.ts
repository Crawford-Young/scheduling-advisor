import { habitsQuerySchema, scheduleQuerySchema } from '@/lib/api-v1/contract'
import { readResponse, serveApi, serveQuery } from '@/server/api-v1/endpoint'
import {
  getAppEventFor,
  getAppHabitsFor,
  getAppProfileFor,
  getAppScheduleFor,
} from '@/server/core/app-reads'
import { syncAfterRead } from '@/server/google-import/on-read'
import type { SyncLifetime } from '@/lib/google-import'

// The GET handlers of `/api/v1` (docs/agents/api-v1.md). A plain server-only
// module, never 'use server': the route files under src/app/api/v1 only name
// which one they serve. Each hands its read the user the token names.

export function getProfile(req: Request): Promise<Response> {
  return serveApi(req, async (userId) => readResponse(await getAppProfileFor(userId)))
}

/**
 * The schedule. A read starts the person's Google import when it is stale,
 * after the answer, as the calendar page and the MCP schedule read do.
 */
export function getSchedule(req: Request, lifetime: SyncLifetime): Promise<Response> {
  return serveQuery(req, scheduleQuerySchema, async (userId, query) => {
    const schedule = await getAppScheduleFor(userId, query)
    if ('data' in schedule) syncAfterRead(userId, lifetime)
    return schedule
  })
}

export function getHabits(req: Request): Promise<Response> {
  return serveQuery(req, habitsQuerySchema, getAppHabitsFor)
}

export function getEvent(req: Request, eventId: string): Promise<Response> {
  return serveApi(req, async (userId) => readResponse(await getAppEventFor(userId, eventId)))
}
