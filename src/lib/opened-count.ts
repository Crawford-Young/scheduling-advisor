import { z } from 'zod'
import { HTTP_UNAUTHORIZED, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import type { OpenedParts } from '@/lib/sharing-strictness'

// The question the series form and "This event / All in series" ask the server:
// how many upcoming sessions a save would open. Client-safe: the URL, its way
// back into an input for `countOpenedSessionsSchema`, and the read itself.

const OPENED_COUNT_PATH = '/api/series/opened-count'
/** How long the forms wait before they ask without a number. */
const OPENED_COUNT_TIMEOUT_MS = 5000

/** What a count is asked with: the series, and what the save does to it. */
export interface OpenedCountAsk extends OpenedParts {
  readonly seriesId: string
  /** "All in series" asked from this event; without it, the series form's save. */
  readonly eventId?: string
  /** The save makes the upcoming sessions again. */
  readonly changesRule?: true
}

/** The one part that is a list: a parameter for each block. */
const BLOCK_IDS = 'sharedBlockIds'
const SWITCHES: ReadonlySet<string> = new Set([
  'locationVisible',
  'descriptionVisible',
  'changesRule',
])

export function openedCountUrl({ sharedBlockIds = [], ...parts }: OpenedCountAsk): string {
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(parts)) {
    if (value !== undefined) params.append(name, String(value))
  }
  for (const id of sharedBlockIds) params.append(BLOCK_IDS, id)
  return `${OPENED_COUNT_PATH}?${params.toString()}`
}

function inputValue(params: URLSearchParams, name: string): unknown {
  const values = params.getAll(name)
  // A part named twice stays a list, which the schema refuses.
  if (name === BLOCK_IDS || values.length > 1) return values
  return SWITCHES.has(name) && values[0] === 'true' ? true : values[0]
}

/** The query as an input still to be validated: whatever it names is in it. */
export function openedCountInput(params: URLSearchParams): Readonly<Record<string, unknown>> {
  return Object.fromEntries([...params.keys()].map((name) => [name, inputValue(params, name)]))
}

const answerSchema = z.object({ count: z.int().nonnegative() })

/**
 * The count, or null when it is refused or takes too long. A plain fetch, never
 * a server action (#822): Next sends a page's actions one at a time, so the
 * save would wait behind it. A 401 throws the error the signed-out notice
 * knows; a request that fails throws.
 */
export async function fetchOpenedCount(ask: OpenedCountAsk): Promise<number | null> {
  const signal = AbortSignal.timeout(OPENED_COUNT_TIMEOUT_MS)
  try {
    const response = await fetch(openedCountUrl(ask), { cache: 'no-store', signal })
    if (response.status === HTTP_UNAUTHORIZED) throw new Error(SIGNED_OUT_ACTION_MESSAGE)
    if (!response.ok) return null
    return answerSchema.parse(await response.json()).count
  } catch (error) {
    if (signal.aborted) return null
    throw error
  }
}
