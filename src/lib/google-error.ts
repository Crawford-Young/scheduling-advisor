// What a Google import failure log may say about Google's answer (#656): the
// HTTP status and one reason word from a closed list. Never the message, the
// URL, the config or headers, the calendar id or a token: a Gaxios error holds
// all of them. Pure, no env: server modules import it beside `errorName`.
import { unwrapQueryError } from '@/lib/db-errors'

/** The reasons a log may name: Google's own words, read from a closed list. */
export const GOOGLE_REASONS = [
  'accessNotConfigured',
  'SERVICE_DISABLED',
  'forbidden',
  'insufficientPermissions',
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'notFound',
  'authError',
  'PERMISSION_DENIED',
  'UNAUTHENTICATED',
] as const

/** Any reason Google gave that is not on the list, or none at all. */
const OTHER_REASON = 'other'

export type GoogleReason = (typeof GOOGLE_REASONS)[number] | typeof OTHER_REASON

/** Google's answer as a log may carry it; each field is present only when read. */
export interface GoogleErrorFields {
  readonly httpStatus?: number
  readonly googleReason?: GoogleReason
}

const MIN_HTTP_STATUS = 100
const MAX_HTTP_STATUS = 599
export const HTTP_UNAUTHORIZED = 401
export const HTTP_FORBIDDEN = 403
export const HTTP_TOO_MANY_REQUESTS = 429
/** The reasons that mean the Calendar API is not enabled for the app's Google project. */
const NOT_SET_UP_REASONS: ReadonlySet<GoogleReason> = new Set([
  'accessNotConfigured',
  'SERVICE_DISABLED',
])

/** `value[key]`, or undefined when `value` is not an object. */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Readonly<Record<string, unknown>>)[key]
    : undefined
}

function isGoogleReason(value: unknown): value is (typeof GOOGLE_REASONS)[number] {
  return (GOOGLE_REASONS as readonly unknown[]).includes(value)
}

function httpStatusOf(response: unknown): number | undefined {
  const status = field(response, 'status')
  return Number.isInteger(status) &&
    (status as number) >= MIN_HTTP_STATUS &&
    (status as number) <= MAX_HTTP_STATUS
    ? (status as number)
    : undefined
}

/** `error.errors[0].reason`, else `error.status`, from Google's JSON body; `other` off the list. */
function reasonOf(response: unknown): GoogleReason {
  const body = field(field(response, 'data'), 'error')
  const first: unknown = field(field(body, 'errors'), '0')
  const reason = field(first, 'reason') ?? field(body, 'status')
  return isGoogleReason(reason) ? reason : OTHER_REASON
}

/**
 * The HTTP status and the allowlisted reason of a Gaxios-shaped error (drizzle's
 * query wrapper unwrapped), each only when present. An error with no response,
 * or anything not an Error, gives neither. Never throws: it runs inside catches.
 */
export function googleErrorFields(error: unknown): GoogleErrorFields {
  try {
    const inner = unwrapQueryError(error)
    if (!(inner instanceof Error)) return {}
    const response = field(inner, 'response')
    if (typeof response !== 'object' || response === null) return {}
    const httpStatus = httpStatusOf(response)
    return { ...(httpStatus !== undefined && { httpStatus }), googleReason: reasonOf(response) }
  } catch {
    return {}
  }
}

/** Google refused because the Calendar API is not enabled for the app (403, a closed reason). */
export function isGoogleApiNotSetUp({ httpStatus, googleReason }: GoogleErrorFields): boolean {
  return (
    httpStatus === HTTP_FORBIDDEN &&
    googleReason !== undefined &&
    NOT_SET_UP_REASONS.has(googleReason)
  )
}
