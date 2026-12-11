'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { users } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { DEFAULT_USER_TIME_ZONE } from '@/lib/stored-time-zone'
import { storedZoneFor, userTimeZoneSchema } from '@/lib/user-time-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies one zone,
// parsed by the strict `userTimeZoneSchema` (any other key, a user id included,
// is refused), and every write is bound to the session user's row. The stored
// zone is a canonical IANA name (`canonicalSeriesTimeZone`), never an offset,
// so the MCP reads and any later `AT TIME ZONE` read it as Intl does (#362).
// `UTC` is the unset default the capture may replace; a picked UTC is stored
// as `Etc/UTC`, which the capture's guard never matches.

interface Failure {
  readonly error: unknown
}
interface Captured {
  readonly data: { readonly written: boolean }
}
interface ZoneSet {
  readonly data: { readonly timeZone: string }
}
type CaptureTimeZoneResult = Captured | Failure
type SetTimeZoneResult = ZoneSet | Failure
interface SignedInZone {
  readonly userId: string
  readonly timeZone: string
}

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const
const NOT_FOUND = { error: 'Not found' } as const

/** The session user and the parsed zone, or the refusal. */
async function signedInZone(input: unknown): Promise<SignedInZone | Failure> {
  const session = await auth()
  if (!session?.user?.id) return UNAUTHORIZED
  // Fails open: saving your own zone costs no AI.
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return RATE_LIMITED
  const parsed = userTimeZoneSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  return { userId: session.user.id, timeZone: parsed.data.timeZone }
}

/**
 * Stores the browser's zone while the stored one is still the default UTC. The
 * UPDATE's WHERE carries `timezone = 'UTC'`, so it never overwrites a zone the
 * person chose, even one saved between the page's read and this call. A write
 * revalidates /settings, and Next re-renders whichever page is open once (for a
 * new user usually /calendar, once per user), so /settings picks the zone up (#369).
 */
export async function captureTimeZone(input: unknown): Promise<CaptureTimeZoneResult> {
  const caller = await signedInZone(input)
  if ('error' in caller) return caller
  if (caller.timeZone === DEFAULT_USER_TIME_ZONE) return { data: { written: false } }
  const rows = await db
    .update(users)
    .set({ timezone: caller.timeZone })
    .where(and(eq(users.id, caller.userId), eq(users.timezone, DEFAULT_USER_TIME_ZONE)))
    .returning({ timezone: users.timezone })
  const written = rows.length > 0
  // Revalidating inside an action re-renders the open page, not only /settings;
  // /settings may be it, and it read the zone before this ran.
  if (written) revalidatePath('/settings')
  return { data: { written } }
}

/**
 * Stores the zone the person picked in Settings, over whatever was stored. A
 * picked UTC is stored as `Etc/UTC`, so the capture never takes it for unset.
 */
export async function setTimeZone(input: unknown): Promise<SetTimeZoneResult> {
  const caller = await signedInZone(input)
  if ('error' in caller) return caller
  const [row] = await db
    .update(users)
    .set({ timezone: storedZoneFor(caller.timeZone) })
    .where(eq(users.id, caller.userId))
    .returning({ timezone: users.timezone })
  if (!row) return NOT_FOUND
  revalidatePath('/settings')
  return { data: { timeZone: row.timezone } }
}
