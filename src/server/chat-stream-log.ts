import { APICallError, RetryError, StreamProviderError } from 'ai'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { ProviderStreamCutError } from '@/server/chat-provider-stream'

// The stream error types @ai-sdk/anthropic maps to a status, plus Anthropic's
// documented `timeout_error` (504), which the SDK does not map (#540, #547). A
// stream error's `type` is logged only when it is one of these, never free text.
const PROVIDER_ERROR_TYPES: ReadonlySet<unknown> = new Set([
  'api_error',
  'overloaded_error',
  'rate_limit_error',
  'request_too_large',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'billing_error',
  'invalid_request_error',
  'timeout_error',
])
const isProviderErrorType = (value: unknown): value is string => PROVIDER_ERROR_TYPES.has(value)

// What a stream error log may add to the error name: typed values only.
interface StreamErrorFields {
  statusCode?: number
  isRetryable?: boolean
  errorType?: string
  causeName?: string
}

// The two stream onError logs (#531): the error name plus, for the AI SDK's
// APICallError only, its numeric status and retry flag, so overload,
// rate-limit and auth failures can be told apart. An AI_RetryError (what a
// call that failed after its retries throws) adds the same two from its last
// error when that is an APICallError; an AI_StreamProviderError (a provider
// error mid-stream) adds only its `type`, when it is a known one (#540); a
// ProviderStreamCutError adds the name of what the stream threw, if it did.
// Never a message, body, data, code, headers, cause, url or request values
// (provider text). The fields are read inside the guard, so a getter that
// throws costs only these fields.
export function safeLogStreamError(message: string, err: unknown): void {
  try {
    const fields: StreamErrorFields = {}
    try {
      const callError = RetryError.isInstance(err) ? err.lastError : err
      if (APICallError.isInstance(callError)) {
        const { statusCode, isRetryable } = callError
        if (typeof statusCode === 'number') fields.statusCode = statusCode
        if (typeof isRetryable === 'boolean') fields.isRetryable = isRetryable
      } else if (StreamProviderError.isInstance(err)) {
        const { type } = err
        if (isProviderErrorType(type)) fields.errorType = type
      } else if (err instanceof ProviderStreamCutError && err.cause !== undefined) {
        // The provider wraps a lost socket in an APICallError of its own.
        const { cause } = err
        const wrapped = APICallError.isInstance(cause) && cause.cause !== undefined
        fields.causeName = errorName(wrapped ? cause.cause : cause)
      }
    } catch {
      // Unreadable fields: log the name alone.
    }
    logger.error({ errorName: errorName(unwrapQueryError(err)), ...fields }, message)
  } catch {
    // Nothing left to report to.
  }
}
