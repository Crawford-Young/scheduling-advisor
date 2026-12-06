import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { neon, neonConfig } from '@neondatabase/serverless'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { migrate } from 'drizzle-orm/neon-http/migrator'
import * as schema from '@/db/schema'
import { assertDisposableDatabaseUrl } from './disposable-database.mjs'
import {
  E2E_DATABASE_URL,
  E2E_PG_URL,
  NEON_SHIM_SQL_URL,
  SEEDED_TODAY_EVENT_TITLE,
  SEEDED_USER,
} from './e2e-config'

/**
 * Test-process access to the signed-in database, through the same Neon HTTP
 * driver and drizzle schema the app uses, pointed at the local shim.
 * `neonConfig` is module state of THIS Playwright worker only; the app's dev
 * server is a separate process.
 */
neonConfig.fetchEndpoint = NEON_SHIM_SQL_URL

const db = drizzle(neon(E2E_DATABASE_URL), { schema })

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../../src/db/migrations', import.meta.url))
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const NOON_UTC_HOUR = 12
const HALF_HOUR_MS = 30 * 60 * 1000
const TWO_HOURS_MS = 2 * 60 * 60 * 1000

/**
 * Wipes the database and applies every migration in journal order with
 * drizzle's neon-http migrator, the path production migrations take. Refuses
 * first unless E2E_PG_URL names a disposable database (the shim refuses too).
 */
export async function resetDatabase(): Promise<void> {
  assertDisposableDatabaseUrl(E2E_PG_URL)
  await db.execute(sql.raw('DROP SCHEMA IF EXISTS drizzle CASCADE'))
  await db.execute(sql.raw('DROP SCHEMA IF EXISTS public CASCADE'))
  await db.execute(sql.raw('CREATE SCHEMA public'))
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER })
}

/** Today's noon UTC: always inside the default 9-17 calendar window. */
function seededNoon(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), NOON_UTC_HOUR),
  )
}

/** One user with a username, and three events today (10:00, 12:00, 14:00 UTC). */
export async function seedBaseline(): Promise<void> {
  await db.insert(schema.users).values(SEEDED_USER)
  // The one-time sharing setup dialog is answered, so it never covers the page.
  await db
    .insert(schema.calendarPrefs)
    .values({ userId: SEEDED_USER.id, sharingSetupAt: new Date() })
  const noon = seededNoon()
  const at = (offsetMs: number): Date => new Date(noon.getTime() + offsetMs)
  await db.insert(schema.events).values([
    {
      userId: SEEDED_USER.id,
      title: 'E2E seeded focus block',
      startAt: at(-TWO_HOURS_MS),
      endAt: at(-TWO_HOURS_MS + HALF_HOUR_MS),
    },
    {
      userId: SEEDED_USER.id,
      title: SEEDED_TODAY_EVENT_TITLE,
      startAt: noon,
      endAt: at(HALF_HOUR_MS),
    },
    {
      userId: SEEDED_USER.id,
      title: 'E2E seeded review',
      startAt: at(TWO_HOURS_MS),
      endAt: at(TWO_HOURS_MS + HALF_HOUR_MS),
    },
  ])
}

/**
 * Runs one raw SQL string through the shim, as the app's driver would. Lets
 * the setup prove the shim refuses what Neon refuses.
 */
export async function executeRaw(statement: string): Promise<void> {
  await db.execute(sql.raw(statement))
}

/**
 * Start of the seeded event with this title, as stored. Specs read it back
 * rather than recompute "today", so a run crossing midnight or a week
 * boundary still looks where setup seeded.
 */
export async function seededEventStart(title: string): Promise<Date> {
  const [row] = await db
    .select({ startAt: schema.events.startAt })
    .from(schema.events)
    .where(and(eq(schema.events.userId, SEEDED_USER.id), eq(schema.events.title, title)))
  if (!row?.startAt) throw new Error(`No seeded event titled "${title}"; did setup run?`)
  return row.startAt
}

/** A fresh Auth.js database session for the seeded user; returns its token. */
export async function createSession(): Promise<string> {
  const sessionToken = randomUUID()
  await db.insert(schema.sessions).values({
    sessionToken,
    userId: SEEDED_USER.id,
    expires: new Date(Date.now() + SESSION_TTL_MS),
  })
  return sessionToken
}

export async function deleteSession(sessionToken: string): Promise<void> {
  await db.delete(schema.sessions).where(eq(schema.sessions.sessionToken, sessionToken))
}

/** Fixed ids, so every worker's beforeAll can insert them and only one lands. */
const A11Y_FIXTURE_IDS = {
  grant: '00000000-0000-4000-8000-00000000a001',
  usage: '00000000-0000-4000-8000-00000000a002',
  completedEvent: '00000000-0000-4000-8000-00000000a003',
  checkIn: '00000000-0000-4000-8000-00000000a004',
  general: '00000000-0000-4000-8000-00000000a005',
} as const
const DAY_MS = 24 * 60 * 60 * 1000
const GRANT_CREDITS = 100
const USAGE_CREDITS = -5

/**
 * The tinted states the light/dark contrast sweep must see: a credit and a
 * debit in the token ledger, a completed one-off event (tomorrow, so the
 * seeded day the calendar specs read is untouched), and a check-in and a
 * general conversation for the reflections badges. Idempotent.
 */
export async function seedAccessibilityFixtures(): Promise<void> {
  const noon = seededNoon()
  await db
    .insert(schema.tokenLedger)
    .values([
      {
        id: A11Y_FIXTURE_IDS.grant,
        userId: SEEDED_USER.id,
        type: 'monthly_grant',
        amount: GRANT_CREDITS,
      },
      { id: A11Y_FIXTURE_IDS.usage, userId: SEEDED_USER.id, type: 'usage', amount: USAGE_CREDITS },
    ])
    .onConflictDoNothing()
  await db
    .insert(schema.events)
    .values({
      id: A11Y_FIXTURE_IDS.completedEvent,
      userId: SEEDED_USER.id,
      title: 'E2E completed errand',
      startAt: new Date(noon.getTime() + DAY_MS),
      endAt: new Date(noon.getTime() + DAY_MS + HALF_HOUR_MS),
      status: 'completed',
    })
    .onConflictDoNothing()
  await db
    .insert(schema.conversations)
    .values([
      {
        id: A11Y_FIXTURE_IDS.checkIn,
        userId: SEEDED_USER.id,
        type: 'check_in',
        title: 'Evening check-in',
      },
      {
        id: A11Y_FIXTURE_IDS.general,
        userId: SEEDED_USER.id,
        type: 'general',
        title: 'Planning the week',
      },
    ])
    .onConflictDoNothing()
}

/** A second person whose profile the seeded user visits: not a friend, so "Add friend" shows. */
export const PROFILE_FIXTURE_USER = {
  id: 'e2e-user-0002',
  email: 'e2e-robin@example.test',
  name: 'Robin Example',
  username: 'e2e_robin',
  bio: 'Early runs, long focus blocks, and a standing Friday review with the team.',
} as const
const PROFILE_FIXTURE_EVENT_IDS = [
  '00000000-0000-4000-8000-00000000b001',
  '00000000-0000-4000-8000-00000000b002',
  '00000000-0000-4000-8000-00000000b003',
] as const

/**
 * `PROFILE_FIXTURE_USER` with a bio and three events on the seeded day: a
 * public one (full chip), a busy one ("Busy" chip) and a private one (never
 * shown). Idempotent: fixed ids.
 */
export async function seedProfileFixtures(): Promise<void> {
  const noon = seededNoon()
  const at = (offsetMs: number): Date => new Date(noon.getTime() + offsetMs)
  await db.insert(schema.users).values(PROFILE_FIXTURE_USER).onConflictDoNothing()
  await db
    .insert(schema.events)
    .values([
      {
        id: PROFILE_FIXTURE_EVENT_IDS[0],
        userId: PROFILE_FIXTURE_USER.id,
        title: 'E2E public run',
        startAt: at(-TWO_HOURS_MS),
        endAt: at(-TWO_HOURS_MS + HALF_HOUR_MS),
        visibility: 'public',
      },
      {
        id: PROFILE_FIXTURE_EVENT_IDS[1],
        userId: PROFILE_FIXTURE_USER.id,
        title: 'E2E busy meeting',
        startAt: noon,
        endAt: at(HALF_HOUR_MS),
        visibility: 'busy',
      },
      {
        id: PROFILE_FIXTURE_EVENT_IDS[2],
        userId: PROFILE_FIXTURE_USER.id,
        title: 'E2E private appointment',
        startAt: at(TWO_HOURS_MS),
        endAt: at(TWO_HOURS_MS + HALF_HOUR_MS),
        visibility: 'private',
      },
    ])
    .onConflictDoNothing()
}

/** Title of the chip seeded on weekday `index` (0 = Sunday) by `seedCalendarWeekChips`. */
export function weekChipTitle(index: number): string {
  return `E2E week chip ${index}`
}

const DAYS_PER_WEEK = 7
const CHIP_START_OFFSET_HOURS = 3

/**
 * One chip per day column (Sunday to Saturday) of the week holding the seeded
 * day, mid-afternoon UTC, for specs that open every column's popover.
 * Idempotent: fixed ids.
 */
export async function seedCalendarWeekChips(): Promise<void> {
  const noon = seededNoon()
  const sunday = noon.getTime() - noon.getUTCDay() * DAY_MS
  await db
    .insert(schema.events)
    .values(
      Array.from({ length: DAYS_PER_WEEK }, (_, index) => {
        const startAt = new Date(sunday + index * DAY_MS + CHIP_START_OFFSET_HOURS * 3_600_000)
        return {
          id: `00000000-0000-4000-8000-00000000c00${index}`,
          userId: SEEDED_USER.id,
          title: weekChipTitle(index),
          startAt,
          endAt: new Date(startAt.getTime() + HALF_HOUR_MS),
        }
      }),
    )
    .onConflictDoNothing()
}
