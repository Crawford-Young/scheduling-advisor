// What a failed Microsoft call may say about itself (cybond-specs#62): a stage,
// the HTTP status and one reason from a closed list. The error carries nothing
// else, so no log, `last_error` or error report can hold a URL, a token, a
// calendar id or Microsoft's own message. Pure, no env.

/** Microsoft's own codes, read from a closed list. */
export const MICROSOFT_REASONS = [
  // Graph
  'InvalidAuthenticationToken',
  'ErrorAccessDenied',
  'ErrorItemNotFound',
  'MailboxNotEnabledForRESTAPI',
  'ApplicationThrottled',
  'TooManyRequests',
  'ErrorInternalServerTransientError',
  'ServiceNotAvailable',
  // The token endpoint
  'invalid_client',
  'invalid_request',
  'invalid_scope',
  'invalid_grant',
  'unauthorized_client',
  'temporarily_unavailable',
  'server_error',
] as const

export type MicrosoftReason = (typeof MICROSOFT_REASONS)[number]

/**
 * `network`: no answer. `timeout`: none in time. `malformed`: an answer the
 * client cannot read. `too-many-pages`: a list that never ends. `foreign-link`:
 * a next page off the Graph host. `other`: a Microsoft code off the list.
 */
export type OutlookReason =
  | MicrosoftReason
  | 'network'
  | 'timeout'
  | 'malformed'
  | 'too-many-pages'
  | 'foreign-link'
  | 'other'

export type OutlookStage = 'token' | 'graph'

export interface OutlookErrorFields {
  readonly outlookStage?: OutlookStage
  readonly httpStatus?: number
  readonly outlookReason?: OutlookReason
}

export class OutlookError extends Error {
  override readonly name = 'OutlookError'

  constructor(
    readonly stage: OutlookStage,
    readonly reason: OutlookReason,
    readonly httpStatus?: number,
  ) {
    super(`Outlook ${stage} call failed`)
  }
}

export function microsoftReasonOf(code: unknown): MicrosoftReason | 'other' {
  return (MICROSOFT_REASONS as readonly unknown[]).includes(code)
    ? (code as MicrosoftReason)
    : 'other'
}

/** The loggable fields of an Outlook failure; none for any other error. */
export function outlookErrorFields(error: unknown): OutlookErrorFields {
  if (!(error instanceof OutlookError)) return {}
  const { stage, reason, httpStatus } = error
  return {
    outlookStage: stage,
    outlookReason: reason,
    ...(httpStatus !== undefined && { httpStatus }),
  }
}
