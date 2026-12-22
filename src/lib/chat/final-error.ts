import { APICallError } from 'ai'
import { HTTP_UNAUTHORIZED } from '@/lib/login-callback'

/** /api/chat refuses the request itself with these: bad body, not the caller's chat (#383). */
export const HTTP_BAD_REQUEST = 400
export const HTTP_FORBIDDEN = 403
/** Out of tokens: the balance gate answers this until the balance changes (#464). */
export const HTTP_PAYMENT_REQUIRED = 402

const FINAL_STATUSES: readonly number[] = [
  HTTP_BAD_REQUEST,
  HTTP_UNAUTHORIZED,
  HTTP_PAYMENT_REQUIRED,
  HTTP_FORBIDDEN,
]

/** A chat error that the next send on this page would only meet again. */
export function isFinalError(error: Error): boolean {
  return APICallError.isInstance(error) && FINAL_STATUSES.includes(error.statusCode ?? 0)
}
