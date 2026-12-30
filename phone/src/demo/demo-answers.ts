/** How the demo answers: as the API client would give it. */
import type { ErrorCode } from '@/api/contract'
import type { ApiResult } from '@/data/source'
import type { EventDetail } from '@/pure/types'

export const ok = <T>(data: T): ApiResult<T> => ({ ok: true, data })

export const refused = <T>(status: number, code: ErrorCode, event?: EventDetail): ApiResult<T> => ({
  ok: false,
  error: { kind: 'refused', status, code, ...(event && { event }) },
})

export const invalid = <T>(): ApiResult<T> => refused(400, 'invalid_request')
export const notFound = <T>(): ApiResult<T> => refused(404, 'not_found')
