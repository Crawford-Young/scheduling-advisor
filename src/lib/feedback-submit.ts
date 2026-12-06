import type { FeedbackReport, FeedbackSubmitResult } from '@crawfordyoung/ui'

// Client-safe: `FeedbackWidget`'s `onSubmit`. Its rejection message is what the
// widget shows, so every failure becomes a sentence.

export const FEEDBACK_ENDPOINT = '/api/feedback'
/** The widget cannot close while a report sends, so the request must settle. */
export const FEEDBACK_SUBMIT_TIMEOUT_MS = 30_000
export const FEEDBACK_SEND_FAILED = 'Could not send the report. Try again.'
export const FEEDBACK_UNREACHABLE = 'Could not reach the server. Try again.'

function stringField(body: unknown, key: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value: unknown = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

/** Posts the report to the admin-only route; resolves with the filed issue's url. */
export async function submitFeedback(report: FeedbackReport): Promise<FeedbackSubmitResult> {
  let response: Response
  try {
    response = await fetch(FEEDBACK_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(FEEDBACK_SUBMIT_TIMEOUT_MS),
    })
  } catch {
    throw new Error(FEEDBACK_UNREACHABLE)
  }
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new Error(stringField(body, 'message') ?? FEEDBACK_SEND_FAILED)
  const url = stringField(body, 'issueUrl')
  return url === undefined ? {} : { url }
}
