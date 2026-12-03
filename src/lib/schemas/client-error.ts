import { z } from 'zod'

/** Field caps. The client truncates to these before sending, so a valid report never fails them. */
export const CLIENT_ERROR_MESSAGE_MAX = 1000
export const CLIENT_ERROR_STACK_MAX = 8000
export const CLIENT_ERROR_URL_MAX = 2048
/** Next's `error.digest`, a short hash naming the matching server log entry. */
export const CLIENT_ERROR_DIGEST_MAX = 256

/** Hard ceiling on the request body, checked before it is parsed. */
export const CLIENT_ERROR_BODY_MAX_BYTES = 16_384

/** `boundary`: a render error caught by a route `error.tsx` or `global-error.tsx`. */
export const CLIENT_ERROR_KINDS = ['error', 'unhandledrejection', 'boundary'] as const

/**
 * One browser error, uncaught or caught by a route boundary, as posted to
 * `/api/client-errors`. Pure module: the client reporter and the route both
 * import it.
 */
export const clientErrorReportSchema = z
  .object({
    kind: z.enum(CLIENT_ERROR_KINDS),
    message: z.string().min(1).max(CLIENT_ERROR_MESSAGE_MAX),
    stack: z.string().max(CLIENT_ERROR_STACK_MAX).optional(),
    source: z.string().max(CLIENT_ERROR_URL_MAX).optional(),
    line: z.number().int().nonnegative().optional(),
    column: z.number().int().nonnegative().optional(),
    digest: z.string().min(1).max(CLIENT_ERROR_DIGEST_MAX).optional(),
    page: z.string().max(CLIENT_ERROR_URL_MAX),
  })
  .strict()

export type ClientErrorReport = z.infer<typeof clientErrorReportSchema>
