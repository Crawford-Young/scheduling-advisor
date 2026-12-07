import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { neon, neonConfig } from '@neondatabase/serverless'
import { and, asc, eq, like, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { migrate } from 'drizzle-orm/neon-http/migrator'
import * as schema from '@/db/schema'
import type { CheckInResults, SessionPlan } from '@/lib/schemas/session-plan'
import { PUSH_UP_DIAGRAM, SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import { assertDisposableDatabaseUrl } from './disposable-database.mjs'
import {
  E2E_DATABASE_URL,
  E2E_PG_URL,
  FEEDBACK_ADMIN_USER,
  NEON_SHIM_SQL_URL,
  SEEDED_SESSION_EVENT_ID,
  SEEDED_SESSION_EVENT_TITLE,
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

const DAY_MS = 24 * 60 * 60 * 1000
const SESSION_OFFSET_MS = DAY_MS + 4 * 60 * 60 * 1000
const SESSION_LENGTH_MS = 45 * 60 * 1000

/** A realistic plan for the seeded session: every dose kind, cues and two pictures. */
const SEEDED_SESSION_PLAN: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [
        {
          id: 'warm-up',
          name: 'Brisk walk',
          dose: { kind: 'duration', minutes: 5, effort: 'Easy' },
          cues: ['Swing your arms'],
        },
        {
          id: 'push-up',
          name: 'Push-up',
          variant: 'Incline push-up',
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 90 },
          cues: ['Brace your core', 'Elbows at 45°'],
          diagram: PUSH_UP_DIAGRAM,
        },
        {
          id: 'goblet-squat',
          name: 'Goblet squat',
          dose: { kind: 'sets', sets: 3, repsMin: 10, repsMax: 10, restSec: 60, weight: '12 kg' },
          cues: ['Heels down', 'Chest tall'],
          diagram: SQUAT_DIAGRAM,
        },
        {
          id: 'side-plank',
          name: 'Side plank',
          dose: { kind: 'hold', holds: 2, holdSec: 30, restSec: 30, perSide: true },
          cues: ['Hips high'],
        },
        {
          id: 'finisher',
          name: 'Finisher',
          dose: {
            kind: 'circuit',
            rounds: 3,
            restSec: 60,
            parts: [
              { id: 'burpee', name: 'Burpee', dose: { kind: 'duration', minutes: 0.5 } },
              {
                id: 'climber',
                name: 'Mountain climber',
                dose: { kind: 'duration', minutes: 0.5 },
                cues: ['Knees under hips'],
              },
            ],
          },
          cues: [],
        },
      ],
    },
  ],
}

/**
 * One user with a username, three events today (10:00, 12:00, 14:00 UTC), and
 * the session event tomorrow at 16:00 UTC (off the seeded day the calendar specs read).
 */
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
    {
      id: SEEDED_SESSION_EVENT_ID,
      userId: SEEDED_USER.id,
      title: SEEDED_SESSION_EVENT_TITLE,
      startAt: at(SESSION_OFFSET_MS),
      endAt: at(SESSION_OFFSET_MS + SESSION_LENGTH_MS),
      details: [{ id: 'plan', kind: 'exercise', plan: SEEDED_SESSION_PLAN, shared: false }],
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

/**
 * A user who has not answered the sharing setup step (no prefs row), so a spec
 * can answer it without touching the seeded user other specs read. The id is
 * unique per call; `idPrefix` lets a spec mark it (the fake Upstash fails the
 * limiter for ids containing `e2e-limiter-down`).
 */
export async function seedUnansweredUser(idPrefix: string): Promise<string> {
  const id = `${idPrefix}-${randomUUID()}`
  // First run done (cybond-specs#16): the sharing step waits while one is pending.
  await db.insert(schema.users).values({
    id,
    email: `${id}@example.test`,
    name: 'E2E Sharing',
    firstRunDoneAt: new Date(),
  })
  return id
}

/**
 * A brand-new user (cybond-specs#16): a generated username, no events, no
 * prefs row and no first-run stamp, so `/calendar` shows the first run. The
 * id is unique per call, so each test starts fresh; delete it with `deleteUser`.
 */
export async function seedNewUser(): Promise<{ readonly id: string; readonly username: string }> {
  const id = `e2e-new-${randomUUID()}`
  const username = `maya_${id.slice(-8).replace(/-/g, '0')}`
  await db.insert(schema.users).values({
    id,
    email: `${id}@example.test`,
    name: 'Maya Rivera',
    username,
  })
  return { id, username }
}

/** The fields the first run writes, read back for a spec's assertions. */
export async function firstRunState(userId: string): Promise<{
  readonly name: string | null
  readonly username: string | null
  readonly firstRunDoneAt: Date | null
}> {
  const [row] = await db
    .select({
      name: schema.users.name,
      username: schema.users.username,
      firstRunDoneAt: schema.users.firstRunDoneAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
  if (!row) throw new Error(`No user ${userId}; did the spec seed it?`)
  return row
}

/** Gives a user spendable credits, so a model route gets as far as its rate limit. */
export async function grantCredits(userId: string): Promise<void> {
  await db
    .insert(schema.tokenLedger)
    .values({ userId, type: 'monthly_grant', amount: GRANT_CREDITS })
}

/** The saved calendar prefs for a user, or undefined when none exist. */
export async function readCalendarPrefs(
  userId: string,
): Promise<typeof schema.calendarPrefs.$inferSelect | undefined> {
  const [row] = await db
    .select()
    .from(schema.calendarPrefs)
    .where(eq(schema.calendarPrefs.userId, userId))
  return row
}

/** Deletes a user made by `seedUnansweredUser` (sessions and prefs cascade). */
export async function deleteUser(userId: string): Promise<void> {
  await db.delete(schema.users).where(eq(schema.users.id, userId))
}

/** A fresh Auth.js database session (the seeded user's by default); returns its token. */
export async function createSession(userId: string = SEEDED_USER.id): Promise<string> {
  const sessionToken = randomUUID()
  await db.insert(schema.sessions).values({
    sessionToken,
    userId,
    expires: new Date(Date.now() + SESSION_TTL_MS),
  })
  return sessionToken
}

/** A user created before generated usernames: no username, no rename stamp. */
export const LEGACY_USER = {
  id: 'e2e-user-legacy',
  email: 'e2e-legacy@example.test',
  name: 'Maya Legacy',
} as const

/**
 * Inserts LEGACY_USER with a null username, an answered sharing step and a
 * finished first run (so neither covers the calendar), or resets an existing
 * row to that state, so a retried spec starts over. Idempotent.
 */
export async function seedLegacyUser(): Promise<void> {
  const now = new Date()
  const reset = { username: null, lastUsernameChangeAt: null, firstRunDoneAt: now }
  await db
    .insert(schema.users)
    .values({ ...LEGACY_USER, ...reset })
    .onConflictDoUpdate({ target: schema.users.id, set: reset })
  await db
    .insert(schema.calendarPrefs)
    .values({ userId: LEGACY_USER.id, sharingSetupAt: now })
    .onConflictDoUpdate({ target: schema.calendarPrefs.userId, set: { sharingSetupAt: now } })
}

/**
 * Inserts FEEDBACK_ADMIN_USER with a finished first run and an answered
 * sharing step, so the calendar shows straight away. Idempotent.
 */
export async function seedFeedbackAdmin(): Promise<void> {
  const now = new Date()
  await db
    .insert(schema.users)
    .values({ ...FEEDBACK_ADMIN_USER, firstRunDoneAt: now })
    .onConflictDoUpdate({ target: schema.users.id, set: { firstRunDoneAt: now } })
  await db
    .insert(schema.calendarPrefs)
    .values({ userId: FEEDBACK_ADMIN_USER.id, sharingSetupAt: now })
    .onConflictDoUpdate({ target: schema.calendarPrefs.userId, set: { sharingSetupAt: now } })
}

interface UsernameState {
  readonly username: string | null
  readonly lastUsernameChangeAt: Date | null
}

export async function usernameState(userId: string): Promise<UsernameState> {
  const [row] = await db
    .select({
      username: schema.users.username,
      lastUsernameChangeAt: schema.users.lastUsernameChangeAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
  if (!row) throw new Error(`No user ${userId}; did the spec seed it?`)
  return row
}

export async function deleteSession(sessionToken: string): Promise<void> {
  await db.delete(schema.sessions).where(eq(schema.sessions.sessionToken, sessionToken))
}

/** Fixed ids, so every worker's beforeAll can insert them and only one lands. */
export const A11Y_FIXTURE_IDS = {
  grant: '00000000-0000-4000-8000-00000000a001',
  usage: '00000000-0000-4000-8000-00000000a002',
  completedEvent: '00000000-0000-4000-8000-00000000a003',
  checkIn: '00000000-0000-4000-8000-00000000a004',
  general: '00000000-0000-4000-8000-00000000a005',
} as const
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

/**
 * The Me tab spec's own member (cybond-specs#17): it changes sharing
 * defaults, so it never writes to SEEDED_USER's prefs that other specs read.
 */
export const ME_PROFILE_USER = {
  id: 'e2e-user-me-profile',
  email: 'e2e-me-profile@example.test',
  name: 'Jordan Example',
  username: 'e2e_jordan',
  bio: 'Morning swims and an evening walk with the dog.',
} as const
export const ME_PROFILE_EVENT_TITLES = {
  friends: 'E2E friends swim',
  busy: 'E2E busy dentist',
  private: 'E2E private therapy',
} as const
const ME_PROFILE_EVENT_IDS = [
  '00000000-0000-4000-8000-00000000d001',
  '00000000-0000-4000-8000-00000000d002',
  '00000000-0000-4000-8000-00000000d003',
] as const

/**
 * `ME_PROFILE_USER` with an answered sharing step and three events on the
 * seeded day, one per visibility a friend resolves differently: friends (full
 * chip), busy ("Busy" chip) and private (never shown). Idempotent: fixed ids,
 * and an existing prefs row is left alone (a parallel worker may be mid-write).
 */
export async function seedMeProfileUser(): Promise<void> {
  const noon = seededNoon()
  const at = (offsetMs: number): Date => new Date(noon.getTime() + offsetMs)
  await db.insert(schema.users).values(ME_PROFILE_USER).onConflictDoNothing()
  await db
    .insert(schema.calendarPrefs)
    .values({ userId: ME_PROFILE_USER.id, sharingSetupAt: new Date() })
    .onConflictDoNothing()
  await db
    .insert(schema.events)
    .values([
      {
        id: ME_PROFILE_EVENT_IDS[0],
        userId: ME_PROFILE_USER.id,
        title: ME_PROFILE_EVENT_TITLES.friends,
        startAt: at(-TWO_HOURS_MS),
        endAt: at(-TWO_HOURS_MS + HALF_HOUR_MS),
        visibility: 'friends',
      },
      {
        id: ME_PROFILE_EVENT_IDS[1],
        userId: ME_PROFILE_USER.id,
        title: ME_PROFILE_EVENT_TITLES.busy,
        startAt: noon,
        endAt: at(HALF_HOUR_MS),
        visibility: 'busy',
      },
      {
        id: ME_PROFILE_EVENT_IDS[2],
        userId: ME_PROFILE_USER.id,
        title: ME_PROFILE_EVENT_TITLES.private,
        startAt: at(TWO_HOURS_MS),
        endAt: at(TWO_HOURS_MS + HALF_HOUR_MS),
        visibility: 'private',
      },
    ])
    .onConflictDoNothing()
}

/** Puts `ME_PROFILE_USER`'s two sharing defaults back to the column defaults. */
export async function resetMeProfileSharing(): Promise<void> {
  await db
    .update(schema.calendarPrefs)
    .set({ defaultVisibility: 'private', shareDetailsByDefault: false })
    .where(eq(schema.calendarPrefs.userId, ME_PROFILE_USER.id))
}

/** Fixed id of the conversation `seedChatFixtures` inserts, so a spec can open it. */
export const CHAT_FIXTURE_ID = '00000000-0000-4000-8000-00000000c001'
/** Short enough for the 375px header's two title lines beside Reflections, avatar and menu. */
export const CHAT_FIXTURE_TITLE = 'Planning my calmer week'

/**
 * A general conversation with a short, fixed title and one exchange, plus a token
 * grant so the composer shows (an empty balance swaps it for a top-up card),
 * for the chat layout specs. Idempotent: fixed ids.
 */
export async function seedChatFixtures(): Promise<void> {
  await db
    .insert(schema.tokenLedger)
    .values({
      id: '00000000-0000-4000-8000-00000000c004',
      userId: SEEDED_USER.id,
      type: 'monthly_grant',
      amount: GRANT_CREDITS,
    })
    .onConflictDoNothing()
  await db
    .insert(schema.conversations)
    .values({
      id: CHAT_FIXTURE_ID,
      userId: SEEDED_USER.id,
      type: 'general',
      title: CHAT_FIXTURE_TITLE,
    })
    .onConflictDoNothing()
  await db
    .insert(schema.messages)
    .values([
      {
        id: '00000000-0000-4000-8000-00000000c002',
        conversationId: CHAT_FIXTURE_ID,
        role: 'user',
        content: 'Can you look at my week?',
      },
      {
        id: '00000000-0000-4000-8000-00000000c003',
        conversationId: CHAT_FIXTURE_ID,
        role: 'assistant',
        content: 'Your week has room on Thursday afternoon.',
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

/** One event a spec seeds for the seeded user (`seedUserEvents`). */
export interface UserEventSeed {
  readonly title: string
  readonly startAt: Date
  readonly endAt: Date
  readonly fixed?: boolean
}

/** A stored event as `eventsTitled` reads it back. */
export interface StoredUserEvent {
  readonly id: string
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly color: string | null
  readonly fixed: boolean
  readonly seriesId: string | null
  readonly status: 'pending' | 'completed'
}

/**
 * Deletes the seeded user's events, then series, whose title starts with
 * `prefix`, so a retried test that creates or seeds rows under its own prefix
 * starts clean (a Shift drag across days saves a series, cybond-specs#26).
 */
export async function deleteEventsTitled(prefix: string): Promise<void> {
  await db
    .delete(schema.events)
    .where(and(eq(schema.events.userId, SEEDED_USER.id), like(schema.events.title, `${prefix}%`)))
  await db
    .delete(schema.eventSeries)
    .where(
      and(
        eq(schema.eventSeries.userId, SEEDED_USER.id),
        like(schema.eventSeries.title, `${prefix}%`),
      ),
    )
}

/** Inserts events for the seeded user and returns their ids, in order. */
export async function seedUserEvents(rows: readonly UserEventSeed[]): Promise<string[]> {
  const inserted = await db
    .insert(schema.events)
    .values(rows.map((row) => ({ ...row, userId: SEEDED_USER.id })))
    .returning({ id: schema.events.id })
  return inserted.map((row) => row.id)
}

/** The seeded user's events whose title starts with `prefix`, earliest first. */
export async function eventsTitled(prefix: string): Promise<StoredUserEvent[]> {
  return db
    .select({
      id: schema.events.id,
      title: schema.events.title,
      startAt: schema.events.startAt,
      endAt: schema.events.endAt,
      color: schema.events.color,
      fixed: schema.events.fixed,
      seriesId: schema.events.seriesId,
      status: schema.events.status,
    })
    .from(schema.events)
    .where(and(eq(schema.events.userId, SEEDED_USER.id), like(schema.events.title, `${prefix}%`)))
    .orderBy(asc(schema.events.startAt))
}

/** One occurrence `seedSeries` inserts. */
export interface SeriesOccurrenceSeed {
  readonly startAt: Date
  readonly endAt: Date
  readonly status?: 'pending' | 'completed'
}

/** A weekly UTC series `seedSeries` inserts for the seeded user. */
export interface SeriesSeed {
  readonly title: string
  /** Sunday-first weekdays of the rule. */
  readonly weekdays: readonly number[]
  readonly startMinutes: number
  readonly durationMin: number
  /**
   * The generation mark. Set it past the sliding window (8 weeks from now) so a
   * calendar load's generation sweep adds no occurrence of its own.
   */
  readonly generatedThrough: Date
  readonly occurrences: readonly SeriesOccurrenceSeed[]
}

/** The series row as `seriesRow` reads it back. */
export interface StoredSeries {
  readonly title: string
  readonly weekdays: readonly number[] | null
  readonly startMinutes: number
  readonly durationMin: number
}

/**
 * Inserts a weekly series for the seeded user and its occurrences exactly as
 * given (title and rule copied onto each), and returns their ids, in order.
 */
export async function seedSeries(
  seed: SeriesSeed,
): Promise<{ readonly seriesId: string; readonly eventIds: string[] }> {
  const { occurrences, ...rule } = seed
  const [series] = await db
    .insert(schema.eventSeries)
    .values({ ...rule, userId: SEEDED_USER.id, freq: 'weekly', timeZone: 'UTC' })
    .returning({ id: schema.eventSeries.id })
  if (series === undefined) throw new Error(`Could not seed the series ${seed.title}`)
  const inserted = await db
    .insert(schema.events)
    .values(
      occurrences.map((occurrence) => ({
        ...occurrence,
        title: seed.title,
        userId: SEEDED_USER.id,
        seriesId: series.id,
      })),
    )
    .returning({ id: schema.events.id })
  return { seriesId: series.id, eventIds: inserted.map((row) => row.id) }
}

/** The seeded user's series `seriesId`, or undefined when it is gone. */
export async function seriesRow(seriesId: string): Promise<StoredSeries | undefined> {
  const [row] = await db
    .select({
      title: schema.eventSeries.title,
      weekdays: schema.eventSeries.weekdays,
      startMinutes: schema.eventSeries.startMinutes,
      durationMin: schema.eventSeries.durationMin,
    })
    .from(schema.eventSeries)
    .where(and(eq(schema.eventSeries.id, seriesId), eq(schema.eventSeries.userId, SEEDED_USER.id)))
  return row
}

/** Titles seeded by `seedHabitsLayoutFixtures`. */
export const HABITS_LAYOUT_TITLES = {
  mobility: 'Morning mobility routine',
  reading: 'Evening reading',
  standup: 'E2E team standup',
  oneOff: 'E2E dentist appointment',
} as const

const HABITS_LAYOUT_IDS = {
  mobility: '00000000-0000-4000-8000-00000000b001',
  reading: '00000000-0000-4000-8000-00000000b002',
  standup: '00000000-0000-4000-8000-00000000b003',
  mobilityDone: '00000000-0000-4000-8000-00000000b004',
  mobilityNext: '00000000-0000-4000-8000-00000000b005',
  readingNext: '00000000-0000-4000-8000-00000000b006',
  standupNext: '00000000-0000-4000-8000-00000000b007',
  oneOff: '00000000-0000-4000-8000-00000000b008',
} as const
const WEEKS_PAST_GENERATION_WINDOW = 10
const MS_PER_HOUR = 3_600_000
const MS_PER_MINUTE = 60_000
// Early on the seeded week's Sunday: clear of every calendar spec's chips.
const DONE_HOUR_UTC = 6
const MOBILITY_START_MINUTES = 7 * 60
const READING_START_MINUTES = 21 * 60
const STANDUP_START_MINUTES = 9 * 60 + 30
const MOBILITY_DURATION_MIN = 30
const READING_DURATION_MIN = 20
const STANDUP_DURATION_MIN = 15
const MOBILITY_TARGET = 3
const READING_TARGET = 5
const NEXT_WEEK_DAYS = 8
const ONE_OFF_DAYS = 21
const MON_WED_FRI = [1, 3, 5]
const WEEKDAYS = [1, 2, 3, 4, 5]

/**
 * Two habits (tracked series) and one untracked series, each with a pending
 * occurrence next week, one completed habit session this week, and a one-off
 * event three weeks out: everything the Habits page lists, kept out of the
 * calendar week the other specs read. `generatedThrough` sits past the 8-week
 * window, so the page's generation sweep adds nothing near today. Idempotent.
 */
export async function seedHabitsLayoutFixtures(): Promise<void> {
  const noon = seededNoon()
  const sunday = noon.getTime() - noon.getUTCDay() * DAY_MS - NOON_UTC_HOUR * MS_PER_HOUR
  const generatedThrough = new Date(
    noon.getTime() + WEEKS_PAST_GENERATION_WINDOW * DAYS_PER_WEEK * DAY_MS,
  )
  const common = { userId: SEEDED_USER.id, timeZone: 'UTC', generatedThrough } as const
  await db
    .insert(schema.eventSeries)
    .values([
      {
        ...common,
        id: HABITS_LAYOUT_IDS.mobility,
        title: HABITS_LAYOUT_TITLES.mobility,
        color: '#10b981',
        tracked: true,
        weeklyTarget: MOBILITY_TARGET,
        freq: 'weekly',
        weekdays: MON_WED_FRI,
        startMinutes: MOBILITY_START_MINUTES,
        durationMin: MOBILITY_DURATION_MIN,
      },
      {
        ...common,
        id: HABITS_LAYOUT_IDS.reading,
        title: HABITS_LAYOUT_TITLES.reading,
        color: '#6366f1',
        tracked: true,
        weeklyTarget: READING_TARGET,
        freq: 'daily',
        startMinutes: READING_START_MINUTES,
        durationMin: READING_DURATION_MIN,
      },
      {
        ...common,
        id: HABITS_LAYOUT_IDS.standup,
        title: HABITS_LAYOUT_TITLES.standup,
        freq: 'weekly',
        weekdays: WEEKDAYS,
        startMinutes: STANDUP_START_MINUTES,
        durationMin: STANDUP_DURATION_MIN,
      },
    ])
    .onConflictDoNothing()
  const occurrence = (
    id: string,
    seriesId: string,
    title: string,
    startAt: Date,
    durationMin: number,
  ): typeof schema.events.$inferInsert => ({
    id,
    userId: SEEDED_USER.id,
    seriesId,
    title,
    startAt,
    endAt: new Date(startAt.getTime() + durationMin * MS_PER_MINUTE),
    tracked: seriesId !== HABITS_LAYOUT_IDS.standup,
  })
  const nextWeek = (startMinutes: number): Date =>
    new Date(sunday + NEXT_WEEK_DAYS * DAY_MS + startMinutes * MS_PER_MINUTE)
  await db
    .insert(schema.events)
    .values([
      {
        ...occurrence(
          HABITS_LAYOUT_IDS.mobilityDone,
          HABITS_LAYOUT_IDS.mobility,
          HABITS_LAYOUT_TITLES.mobility,
          new Date(sunday + DONE_HOUR_UTC * MS_PER_HOUR),
          MOBILITY_DURATION_MIN,
        ),
        status: 'completed',
      },
      occurrence(
        HABITS_LAYOUT_IDS.mobilityNext,
        HABITS_LAYOUT_IDS.mobility,
        HABITS_LAYOUT_TITLES.mobility,
        nextWeek(MOBILITY_START_MINUTES),
        MOBILITY_DURATION_MIN,
      ),
      occurrence(
        HABITS_LAYOUT_IDS.readingNext,
        HABITS_LAYOUT_IDS.reading,
        HABITS_LAYOUT_TITLES.reading,
        nextWeek(READING_START_MINUTES),
        READING_DURATION_MIN,
      ),
      occurrence(
        HABITS_LAYOUT_IDS.standupNext,
        HABITS_LAYOUT_IDS.standup,
        HABITS_LAYOUT_TITLES.standup,
        nextWeek(STANDUP_START_MINUTES),
        STANDUP_DURATION_MIN,
      ),
      {
        id: HABITS_LAYOUT_IDS.oneOff,
        userId: SEEDED_USER.id,
        title: HABITS_LAYOUT_TITLES.oneOff,
        startAt: new Date(noon.getTime() + ONE_OFF_DAYS * DAY_MS),
        endAt: new Date(noon.getTime() + ONE_OFF_DAYS * DAY_MS + HALF_HOUR_MS),
      },
    ])
    .onConflictDoNothing()
}

/** Titles of the events `seedReflectionUser` puts on today, in time order. */
export const REFLECTION_EVENT_TITLES = {
  walk: 'Reflection morning walk',
  read: 'Reflection evening reading',
  gym: 'Reflection gym session',
} as const

/** A fresh reflection user and the ids of today's three events. */
export interface ReflectionUser {
  readonly id: string
  readonly walkId: string
  readonly readId: string
  readonly gymId: string
}

/** The session check-in `seedReflectionUser` stores for the gym event. */
export const REFLECTION_SESSION_RESULTS = [{ itemId: 'warm-up', status: 'done' }] as const

/**
 * A fresh user for the day check-in (cybond-specs#29): first run done and the
 * sharing step answered (so neither covers the page), no tokens, and three
 * events today (UTC): a walk, a reading block, and a gym session that already
 * has a detailed session check-in (a row WITH a route), which the day must
 * show read-only and never overwrite. Delete it with `deleteUser`.
 */
export async function seedReflectionUser(): Promise<ReflectionUser> {
  const { id } = await seedNewUser()
  await db.update(schema.users).set({ firstRunDoneAt: new Date() }).where(eq(schema.users.id, id))
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: new Date() })
  const noon = seededNoon()
  const at = (offsetMs: number): Date => new Date(noon.getTime() + offsetMs)
  const [walk, read, gym] = await db
    .insert(schema.events)
    .values([
      {
        userId: id,
        title: REFLECTION_EVENT_TITLES.walk,
        startAt: at(-TWO_HOURS_MS),
        endAt: at(-TWO_HOURS_MS + HALF_HOUR_MS),
      },
      { userId: id, title: REFLECTION_EVENT_TITLES.read, startAt: noon, endAt: at(HALF_HOUR_MS) },
      {
        userId: id,
        title: REFLECTION_EVENT_TITLES.gym,
        startAt: at(TWO_HOURS_MS),
        endAt: at(TWO_HOURS_MS + SESSION_LENGTH_MS),
        details: [{ id: 'plan', kind: 'exercise', plan: SEEDED_SESSION_PLAN, shared: false }],
      },
    ])
    .returning({ id: schema.events.id })
  if (!walk || !read || !gym) throw new Error('seedReflectionUser: events were not inserted')
  await db.insert(schema.checkIns).values({
    userId: id,
    eventId: gym.id,
    routeId: 'main',
    occurredAt: at(TWO_HOURS_MS),
    results: [...REFLECTION_SESSION_RESULTS],
  })
  return { id, walkId: walk.id, readId: read.id, gymId: gym.id }
}

/** A stored check-in row, as `checkInsOf` reads it back. */
export interface StoredCheckInRow {
  readonly id: string
  readonly eventId: string | null
  readonly routeId: string | null
  readonly results: CheckInResults
}

/** Every check-in row of a user, oldest event first. */
export async function checkInsOf(userId: string): Promise<StoredCheckInRow[]> {
  return db
    .select({
      id: schema.checkIns.id,
      eventId: schema.checkIns.eventId,
      routeId: schema.checkIns.routeId,
      results: schema.checkIns.results,
    })
    .from(schema.checkIns)
    .where(eq(schema.checkIns.userId, userId))
    .orderBy(asc(schema.checkIns.occurredAt))
}
