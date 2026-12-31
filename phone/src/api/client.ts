/**
 * The calls to the API. The token goes in the Authorization header and nowhere else: a
 * failure carries no text from the request, the answer or a thrown error, and nothing is logged.
 */
import type { z } from 'zod'

import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'

import { createChatClient } from './chat-client'
import {
  acceptFriendResponseSchema,
  declineFriendResponseSchema,
  friendsSchema,
  friendWeekSchema,
  removeFriendResponseSchema,
  createEventResponseSchema,
  deleteEventResponseSchema,
  editEventResponseSchema,
  errorSchema,
  eventDetailSchema,
  habitsSchema,
  profileSchema,
  saveCheckInResponseSchema,
  scheduleSchema,
  seriesDeletePreviewSchema,
} from './contract'
import { openLines } from './json-lines'
import { sendInTime, type Answer, type FetchInit, type FetchLike } from './transport'

export type { FetchInit, FetchLike, FetchResponse } from './transport'
export type { ApiFailure, ApiResult }

const TIMEOUT_MS = 15_000
const OK = 200
const UNAUTHORIZED = 401
const NOT_FOUND = 404
const TOO_MANY_REQUESTS = 429
const CLIENT_ERRORS = 400
const SERVER_ERRORS = 500

export interface ApiClientOptions {
  readonly baseUrl: string
  readonly fetch: FetchLike
  /** Null when signed out. Rejects when the token can't be had just now. */
  readonly getAccessToken: () => Promise<string | null>
  /**
   * The server refused this token: answer a newer one, or null when the sign-in is over.
   * Reject when it can't be renewed just now (no network), which reads as offline.
   * The function given must share one renewal between callers at the same time.
   */
  readonly onUnauthorized: (failedToken: string) => Promise<string | null>
}

export type ApiClient = CybondSource

export interface Call {
  readonly method: FetchInit['method']
  readonly path: string
  readonly body?: string
  /** Where the usual time is too short. */
  readonly timeoutMs?: number
}

export function failureOf({ status, retryAfterSec, body }: Answer): ApiFailure {
  const kind =
    status === UNAUTHORIZED
      ? 'unauthorized'
      : status === TOO_MANY_REQUESTS
        ? 'rate_limited'
        : status >= SERVER_ERRORS
          ? 'server'
          : status >= CLIENT_ERRORS
            ? 'refused'
            : 'unreadable'
  const said = errorSchema.safeParse(body).data
  const code = said?.error.code
  const event = said?.event
  return {
    kind,
    status,
    ...(code !== undefined && { code }),
    ...(retryAfterSec !== undefined && { retryAfterSec }),
    ...(event !== undefined && { event }),
  }
}

function withQuery(path: string, query: object): string {
  const pairs = Object.entries(query)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
  return pairs.length === 0 ? path : `${path}?${pairs.join('&')}`
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const { baseUrl, fetch, getAccessToken, onUnauthorized } = options

  const partsOf = (call: Call, token: string) => ({
    method: call.method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(call.body !== undefined && { 'Content-Type': 'application/json' }),
    },
    ...(call.body !== undefined && { body: call.body }),
  })

  const send = (call: Call, token: string): Promise<Answer> =>
    sendInTime(fetch, `${baseUrl}${call.path}`, partsOf(call, token), call.timeoutMs ?? TIMEOUT_MS)

  /** Sends with the token, and once more with a renewed one. Null when signed out. */
  async function signed<T extends { readonly status: number }>(
    sendWith: (token: string) => Promise<T>,
  ): Promise<T | null> {
    const token = await getAccessToken()
    if (token === null) return null
    const answer = await sendWith(token)
    if (answer.status !== UNAUTHORIZED) return answer
    const renewed = await onUnauthorized(token)
    return renewed === null ? answer : sendWith(renewed)
  }

  async function request<S extends z.ZodType>(
    build: () => Call,
    reader: S,
  ): Promise<ApiResult<z.output<S>>> {
    let call: Call
    try {
      call = build()
    } catch {
      // No address can hold this id, so nothing has it. Not `offline`, which is tried again.
      return { ok: false, error: { kind: 'refused', status: NOT_FOUND, code: 'not_found' } }
    }
    try {
      const answer = await signed((token) => send(call, token))
      if (answer === null) return { ok: false, error: { kind: 'unauthorized' } }

      if (answer.status !== OK) return { ok: false, error: failureOf(answer) }
      const read = reader.safeParse(answer.body)
      return read.success
        ? { ok: true, data: read.data }
        : { ok: false, error: { kind: 'unreadable', status: OK } }
    } catch {
      return { ok: false, error: { kind: 'offline' } }
    }
  }

  const eventPath = (eventId: string): string => `/events/${encodeURIComponent(eventId)}`

  const friendPath = (id: string): string => `/friends/${encodeURIComponent(id)}`

  return {
    // Friends.
    getFriends: () => request(() => ({ method: 'GET', path: '/friends' }), friendsSchema),
    acceptFriendRequest: (id) =>
      request(
        () => ({ method: 'POST', path: `${friendPath(id)}/accept` }),
        acceptFriendResponseSchema,
      ),
    declineFriendRequest: (id) =>
      request(
        () => ({ method: 'POST', path: `${friendPath(id)}/decline` }),
        declineFriendResponseSchema,
      ),
    removeFriend: (id) =>
      request(() => ({ method: 'DELETE', path: friendPath(id) }), removeFriendResponseSchema),
    getFriendWeek: (id, query) =>
      request(
        () => ({ method: 'GET', path: withQuery(`${friendPath(id)}/week`, query) }),
        friendWeekSchema,
      ),

    getProfile: () => request(() => ({ method: 'GET', path: '/profile' }), profileSchema),
    getSchedule: (query) =>
      request(() => ({ method: 'GET', path: withQuery('/schedule', query) }), scheduleSchema),
    getEvent: (eventId) =>
      request(() => ({ method: 'GET', path: eventPath(eventId) }), eventDetailSchema),
    getHabits: (query = {}) =>
      request(() => ({ method: 'GET', path: withQuery('/habits', query) }), habitsSchema),
    saveCheckIn: (eventId, checkIn) =>
      request(
        () => ({
          method: 'PUT',
          path: `${eventPath(eventId)}/check-in`,
          body: JSON.stringify(checkIn),
        }),
        saveCheckInResponseSchema,
      ),
    createEvent: (created) =>
      request(
        () => ({ method: 'POST', path: '/events', body: JSON.stringify(created) }),
        createEventResponseSchema,
      ),
    editEvent: (eventId, edit) =>
      request(
        () => ({ method: 'PATCH', path: eventPath(eventId), body: JSON.stringify(edit) }),
        editEventResponseSchema,
      ),
    deleteEvent: (eventId, query) =>
      request(
        () => ({ method: 'DELETE', path: withQuery(eventPath(eventId), query) }),
        deleteEventResponseSchema,
      ),
    getSeriesDeletePreview: (eventId) =>
      request(
        () => ({ method: 'GET', path: `${eventPath(eventId)}/series-delete-preview` }),
        seriesDeletePreviewSchema,
      ),
    cy: createChatClient({
      request,
      open: (call) =>
        signed((token) => openLines(fetch, `${baseUrl}${call.path}`, partsOf(call, token))),
    }),
  }
}
