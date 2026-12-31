/** An answer that comes line by line, each a JSON object (`application/x-ndjson`). */
import { readAnswer, type Answer, type FetchInit, type FetchLike } from './transport'

/** The server is never silent for longer than 15 seconds; a slow network gets some more. */
export const SILENCE_MS = 40_000
const LINE_BREAK = 10
const OK = 200

export interface Lines {
  readonly status: typeof OK
  /** Hands on each whole line until `onLine` answers true. Rejects when the connection is lost. */
  readonly read: (onLine: (line: string) => boolean) => Promise<void>
}

function joined(one: Uint8Array, other: Uint8Array): Uint8Array {
  const both = new Uint8Array(one.length + other.length)
  both.set(one)
  both.set(other, one.length)
  return both
}

/** Sends the request; a refusal is read whole, as any other answer. */
export async function openLines(
  fetch: FetchLike,
  url: string,
  init: Omit<FetchInit, 'signal' | 'redirect'>,
): Promise<Lines | Answer> {
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  const wait = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => abort.abort(), SILENCE_MS)
  }
  wait()
  try {
    const response = await fetch(url, { ...init, signal: abort.signal, redirect: 'error' })
    if (response.status !== OK) {
      const answer = await readAnswer(response)
      clearTimeout(timer!)
      return answer
    }
    const read = async (onLine: (line: string) => boolean): Promise<void> => {
      const decoder = new TextDecoder()
      try {
        if (!response.body) {
          ;(await response.text()).split('\n').some(onLine)
          return
        }
        const reader = response.body.getReader()
        let rest: Uint8Array = new Uint8Array(0)
        for (;;) {
          const { done, value } = await reader.read()
          if (done || value === undefined) break
          wait()
          rest = joined(rest, value)
          // Split as bytes: a piece may end inside a letter, but no letter holds this byte.
          for (let end = rest.indexOf(LINE_BREAK); end >= 0; end = rest.indexOf(LINE_BREAK)) {
            const line = decoder.decode(rest.subarray(0, end))
            rest = rest.subarray(end + 1)
            if (onLine(line)) return
          }
        }
        onLine(decoder.decode(rest))
      } finally {
        clearTimeout(timer)
        // Closes what is still open after the last line.
        abort.abort()
      }
    }
    return { status: OK, read }
  } catch (error) {
    clearTimeout(timer!)
    throw error
  }
}
