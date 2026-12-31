/** One request with a time limit, for the API and for the token server. */

export interface FetchResponse {
  readonly status: number
  readonly headers: { get(name: string): string | null }
  text(): Promise<string>
}

export interface FetchInit {
  readonly method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE'
  readonly headers: Record<string, string>
  readonly body?: string
  readonly signal: AbortSignal
  /** Neither server ever redirects, so a token follows nowhere else. */
  readonly redirect: 'error'
}

/** The part of `fetch` the app uses. */
export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponse>

export interface Answer {
  readonly status: number
  /** From a Retry-After in whole seconds; its date form is left out. */
  readonly retryAfterSec?: number
  /** Undefined when it is not JSON. */
  readonly body: unknown
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Rejects when no whole answer arrives in time. */
export async function sendInTime(
  fetch: FetchLike,
  url: string,
  init: Omit<FetchInit, 'signal' | 'redirect'>,
  timeoutMs: number,
): Promise<Answer> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: abort.signal, redirect: 'error' })
    const retryAfter = response.headers.get('Retry-After')
    return {
      status: response.status,
      ...(retryAfter !== null && /^\d+$/.test(retryAfter) && { retryAfterSec: Number(retryAfter) }),
      body: parseJson(await response.text()),
    }
  } finally {
    clearTimeout(timer)
  }
}
