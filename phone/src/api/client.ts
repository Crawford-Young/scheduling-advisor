/**
 * The calls to the API. The token goes in the Authorization header and nowhere else: a
 * failure carries no text from the request, the answer or a thrown error, and nothing is logged.
 */
import type { z } from 'zod'

import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'

import {
  errorSchema,
  eventDetailSchema,
  habitsSchema,
  profileSchema,
  saveCheckInResponseSchema,
  scheduleSchema,
} from './contract'

export type { ApiFailure, ApiResult }

const TIMEOUT_MS = 15_000
const OK = 200
const UNAUTHORIZED = 401
const NOT_FOUND = 404
const TOO_MANY_REQUESTS = 429
const CLIENT_ERRORS = 400
const SERVER_ERRORS = 500

export interface FetchResponse {
  readonly status: number
  readonly headers: { get(name: string): string | null }
  text(): Promise<string>
}

export interface FetchInit {
  readonly method: 'GET' | 'PUT'
  readonly headers: Record<string, string>
  readonly body?: string
  readonly signal: AbortSignal
  /** The API never redirects, so the token follows nowhere else. */
  readonly redirect: 'error'
}

/** The part of `fetch` the client uses. */
export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponse>

export interface ApiClientOptions {
  readonly baseUrl: string
  readonly fetch: FetchLike
  /** Null when signed out. Rejects when the token can't be had just now. */
  readonly getAccessToken: () => Promise<string | null>
  /**
   * The server refused the token: answer a new one, or null when the sign-in is over.
   * Reject when it can't be renewed just now (no network), which reads as offline.
   * The function given must share one renewal between callers at the same time.
   */
  readonly onUnauthorized: () => Promise<string | null>
}

export type ApiClient = CybondSource

interface Call {
  readonly method: FetchInit['method']
  readonly path: string
  readonly body?: string
}

interface Answer {
  readonly status: number
  readonly retryAfter: string | null
  readonly body: unknown
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function failureOf({ status, retryAfter, body }: Answer): ApiFailure {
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
  const code = errorSchema.safeParse(body).data?.error.code
  const seconds = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined
  return {
    kind,
    status,
    ...(code !== undefined && { code }),
    ...(seconds !== undefined && { retryAfterSec: seconds }),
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

  /** One attempt. Rejects when no whole answer arrives in time. */
  async function send(call: Call, token: string): Promise<Answer> {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS)
    try {
      const response = await fetch(`${baseUrl}${call.path}`, {
        method: call.method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          ...(call.body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(call.body !== undefined && { body: call.body }),
        signal: abort.signal,
        redirect: 'error',
      })
      return {
        status: response.status,
        retryAfter: response.headers.get('Retry-After'),
        body: parseJson(await response.text()),
      }
    } finally {
      clearTimeout(timer)
    }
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
      const token = await getAccessToken()
      if (token === null) return { ok: false, error: { kind: 'unauthorized' } }

      let answer = await send(call, token)
      if (answer.status === UNAUTHORIZED) {
        const renewed = await onUnauthorized()
        if (renewed !== null) answer = await send(call, renewed)
      }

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

  return {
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
  }
}
