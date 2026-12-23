import { OutlookError, type OutlookStage } from '@/lib/outlook-error'

// The one way out to Microsoft (cybond-specs#62). A PLAIN server-only module.
// A redirect is refused, not followed, so a token or the client secret never
// reaches a second host, and a failure keeps no cause: fetch errors can hold
// the URL.

const TIMEOUT_MS = 20_000
const TIMEOUT_ERROR = 'TimeoutError'

export interface MicrosoftAnswer {
  readonly status: number
  readonly ok: boolean
  /** The parsed JSON body, or null when it is not JSON. */
  readonly body: unknown
}

export async function callMicrosoft(
  stage: OutlookStage,
  url: string,
  init: Pick<RequestInit, 'method' | 'headers' | 'body'>,
): Promise<MicrosoftAnswer> {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    return { status: response.status, ok: response.ok, body: parsed(await response.text()) }
  } catch (error) {
    const timedOut = error instanceof Error && error.name === TIMEOUT_ERROR
    throw new OutlookError(stage, timedOut ? 'timeout' : 'network')
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
