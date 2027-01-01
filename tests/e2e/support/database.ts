import { createCipheriv, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { neon, neonConfig } from '@neondatabase/serverless'
import { and, asc, eq, inArray, like, ne, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { migrate } from 'drizzle-orm/neon-http/migrator'
import * as schema from '@/db/schema'
import { DEFAULT_SLEEP_MINUTES, DEFAULT_WAKE_MINUTES, type DayWindow } from '@/lib/calendar-windows'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { DayVariant } from '@/lib/schemas/series-variants'
import type { CheckInResults, SessionPlan } from '@/lib/schemas/session-plan'
import { PUSH_UP_DIAGRAM, SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import {
  writeGoalEdit,
  writeNewGoal,
  type GoalEditPlan,
  type GoalWritePlan,
} from '@/server/goal-writes'
import { moveEventRows, type EventMovePlan } from '@/server/event-moves'
import { assertDisposableDatabaseUrl } from './disposable-database.mjs'
import { titlePrefix } from './title-prefix'
import { CALENDAR_IMPORT_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import {
  DEV_TOKEN_ENC_KEY,
  E2E_DATABASE_URL,
  E2E_PG_URL,
  FEEDBACK_ADMIN_IMAGE,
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

const LAST_MINUTE_OF_DAY = 1439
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

interface SeededHours {
  readonly workingHoursStart: number
  readonly workingHoursEnd: number
  readonly dayOverrides: Readonly<Record<string, DayWindow>>
}

/**
 * A user past the first run with its own prefs row (default hours in minutes,
 * plus per-day overrides), so a spec can draw per-day hours without touching
 * the seeded user's. Delete it with `deleteUser`.
 */
export async function seedHoursUser(hours: SeededHours): Promise<string> {
  const { id } = await seedNewUser()
  await db.update(schema.users).set({ firstRunDoneAt: new Date() }).where(eq(schema.users.id, id))
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: new Date(), ...hours })
  return id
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
 * Inserts FEEDBACK_ADMIN_USER with a finished first run, an answered sharing
 * step and a cross-origin avatar (FEEDBACK_ADMIN_IMAGE), so the calendar
 * shows straight away. Idempotent.
 */
export async function seedFeedbackAdmin(): Promise<void> {
  const now = new Date()
  await db
    .insert(schema.users)
    .values({ ...FEEDBACK_ADMIN_USER, image: FEEDBACK_ADMIN_IMAGE, firstRunDoneAt: now })
    .onConflictDoUpdate({
      target: schema.users.id,
      set: { image: FEEDBACK_ADMIN_IMAGE, firstRunDoneAt: now },
    })
  // The app's default hours, as an insert that creates a prefs row must pass:
  // the dense week runs from 07:00, and since #761 a chip wholly in the
  // sleeping hours shows only with "Show sleeping hours" on.
  const hours = { workingHoursStart: DEFAULT_WAKE_MINUTES, workingHoursEnd: DEFAULT_SLEEP_MINUTES }
  await db
    .insert(schema.calendarPrefs)
    .values({ userId: FEEDBACK_ADMIN_USER.id, sharingSetupAt: now, ...hours })
    .onConflictDoUpdate({
      target: schema.calendarPrefs.userId,
      set: { sharingSetupAt: now, ...hours },
    })
}

const MINUTES_PER_DAY = 24 * 60
const DENSE_DAY_FIRST_START_MIN = 7 * 60
const DENSE_EVENT_SPACING_MIN = 30
const DENSE_EVENT_LENGTH_MIN = 45

/**
 * Fills the admin's week from `weekStart` (a UTC midnight) with `perDay`
 * overlapping events a day, titled `<prefix> <day>-<n>`, as a Google import
 * fills a calendar (#673). Replaces that prefix's rows first, so a retry
 * starts over; no other spec reads the admin's events.
 */
export async function seedFeedbackAdminWeek(
  prefix: string,
  weekStart: Date,
  perDay: number,
): Promise<void> {
  await db
    .delete(schema.events)
    .where(
      and(
        eq(schema.events.userId, FEEDBACK_ADMIN_USER.id),
        like(schema.events.title, `${prefix}%`),
      ),
    )
  const rows = Array.from({ length: DAYS_PER_WEEK * perDay }, (_, i) => {
    const day = Math.floor(i / perDay)
    const n = i % perDay
    const startMin = day * MINUTES_PER_DAY + DENSE_DAY_FIRST_START_MIN + n * DENSE_EVENT_SPACING_MIN
    const startAt = new Date(weekStart.getTime() + startMin * MS_PER_MINUTE)
    return {
      userId: FEEDBACK_ADMIN_USER.id,
      title: `${prefix} ${day}-${n}`,
      startAt,
      endAt: new Date(startAt.getTime() + DENSE_EVENT_LENGTH_MIN * MS_PER_MINUTE),
    }
  })
  await db.insert(schema.events).values(rows)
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
  checkInMessage: '00000000-0000-4000-8000-00000000a006',
  generalMessage: '00000000-0000-4000-8000-00000000a007',
  template: '00000000-0000-4000-8000-00000000a008',
} as const
/** The template the a11y sweep reads on /templates (#828). */
export const A11Y_TEMPLATE_NAME = 'Morning mobility'
const A11Y_TEMPLATE_MINUTES = 25
const GRANT_CREDITS = 100
const USAGE_CREDITS = -5

/** One credit and one "Cy chat" debit in the seeded user's token history. Idempotent. */
export async function seedTokenHistory(): Promise<void> {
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
}

/**
 * The tinted states the light/dark contrast sweep must see: a credit and a
 * debit in the token ledger, a completed one-off event (tomorrow, so the
 * seeded day the calendar specs read is untouched), and a check-in and a
 * general conversation for the reflections badges, each with one message
 * (Reflections lists no conversation without one), and a template for the
 * Templates page (#828). Idempotent.
 */
export async function seedAccessibilityFixtures(): Promise<void> {
  const noon = seededNoon()
  await seedTokenHistory()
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
  await db
    .insert(schema.messages)
    .values([
      {
        id: A11Y_FIXTURE_IDS.checkInMessage,
        conversationId: A11Y_FIXTURE_IDS.checkIn,
        role: 'user',
        content: 'Today went well.',
      },
      {
        id: A11Y_FIXTURE_IDS.generalMessage,
        conversationId: A11Y_FIXTURE_IDS.general,
        role: 'user',
        content: 'Help me plan the week.',
      },
    ])
    .onConflictDoNothing()
  await db
    .insert(schema.eventTemplates)
    .values({
      id: A11Y_FIXTURE_IDS.template,
      userId: SEEDED_USER.id,
      name: A11Y_TEMPLATE_NAME,
      title: 'Mobility flow',
      durationMinutes: A11Y_TEMPLATE_MINUTES,
      color: 'teal',
      details: [{ id: 'a11y-note', kind: 'note', text: 'Hips, then shoulders', shared: false }],
    })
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

// How long after its user turn a stored reply is dated. Rows are read newest
// first by created_at, so a turn and its reply never share one (#877).
const REPLY_AFTER_MS = 1

/**
 * A general conversation with a short, fixed title and one exchange, plus a token
 * grant so the composer shows (an empty balance swaps it for a top-up card),
 * for the chat layout specs. Idempotent: fixed ids. The reply is dated after
 * its user turn, as `/api/chat` stores them, so row order never rests on a tie.
 */
export async function seedChatFixtures(): Promise<void> {
  const seededAt = Date.now()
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
        createdAt: new Date(seededAt),
      },
      {
        id: '00000000-0000-4000-8000-00000000c003',
        conversationId: CHAT_FIXTURE_ID,
        role: 'assistant',
        content: 'Your week has room on Thursday afternoon.',
        createdAt: new Date(seededAt + REPLY_AFTER_MS),
      },
    ])
    .onConflictDoNothing()
}

/**
 * Stores one exchange the way `/api/chat` does (the user's text, then the
 * reply), for a spec that answers that route itself and so never reaches it.
 * `clientMessageId` is the id the browser sent the text with: a chat opened
 * again finds the turn of a card it drew by it.
 */
export async function recordChatExchange(
  conversationId: string,
  userText: string,
  replyText: string,
  clientMessageId?: string,
): Promise<void> {
  const now = Date.now()
  await db.insert(schema.messages).values([
    { conversationId, role: 'user', content: userText, clientMessageId, createdAt: new Date(now) },
    {
      conversationId,
      role: 'assistant',
      content: replyText,
      createdAt: new Date(now + REPLY_AFTER_MS),
    },
  ])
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

const STORED_EVENT_COLUMNS = {
  id: schema.events.id,
  title: schema.events.title,
  startAt: schema.events.startAt,
  endAt: schema.events.endAt,
  color: schema.events.color,
  fixed: schema.events.fixed,
  seriesId: schema.events.seriesId,
  status: schema.events.status,
} as const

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

/**
 * A title prefix unique to one test (`titlePrefix`: no slug's prefix begins
 * another's), cleared first so a retry starts over.
 */
export async function freshPrefix(scope: string, slug: string): Promise<string> {
  const prefix = titlePrefix(scope, slug)
  await deleteEventsTitled(prefix)
  return prefix
}

/** Inserts events for the seeded user and returns their ids, in order. */
export async function seedUserEvents(rows: readonly UserEventSeed[]): Promise<string[]> {
  const inserted = await db
    .insert(schema.events)
    .values(rows.map((row) => ({ ...row, userId: SEEDED_USER.id })))
    .returning({ id: schema.events.id })
  return inserted.map((row) => row.id)
}

/** A read-only fixture event under a fixed id (`seedFixedEvents`). */
export interface FixedEventSeed extends UserEventSeed {
  readonly id: string
}

/**
 * Inserts read-only fixture events for the seeded user under fixed ids.
 * Idempotent, so a retry or a parallel repeat (`--repeat-each`) of a spec that
 * only reads them shares one copy instead of racing a delete.
 */
export async function seedFixedEvents(rows: readonly FixedEventSeed[]): Promise<void> {
  await db
    .insert(schema.events)
    .values(rows.map((row) => ({ ...row, userId: SEEDED_USER.id })))
    .onConflictDoNothing()
}

/** The seeded user's events whose title starts with `prefix`, earliest first. */
export async function eventsTitled(prefix: string): Promise<StoredUserEvent[]> {
  return db
    .select(STORED_EVENT_COLUMNS)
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
  /** Per-weekday fields (cybond-specs#46); none when absent. */
  readonly dayVariants?: readonly DayVariant[]
}

/** The series row as `seriesRow` reads it back. */
export interface StoredSeries {
  readonly title: string
  readonly weekdays: readonly number[] | null
  readonly startMinutes: number
  readonly durationMin: number
}

const STORED_SERIES_COLUMNS = {
  title: schema.eventSeries.title,
  weekdays: schema.eventSeries.weekdays,
  startMinutes: schema.eventSeries.startMinutes,
  durationMin: schema.eventSeries.durationMin,
} as const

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
    .select(STORED_SERIES_COLUMNS)
    .from(schema.eventSeries)
    .where(and(eq(schema.eventSeries.id, seriesId), eq(schema.eventSeries.userId, SEEDED_USER.id)))
  return row
}

/** The seeded user's series `seriesId`'s per-weekday fields, or undefined when it is gone. */
export async function seriesDayVariants(
  seriesId: string,
): Promise<readonly DayVariant[] | undefined> {
  const [row] = await db
    .select({ dayVariants: schema.eventSeries.dayVariants })
    .from(schema.eventSeries)
    .where(and(eq(schema.eventSeries.id, seriesId), eq(schema.eventSeries.userId, SEEDED_USER.id)))
  return row?.dayVariants
}

/** Titles seeded by `seedEventsTableUser`. */
export const EVENTS_TABLE_TITLES = {
  mobility: 'Morning mobility',
  reading: 'Evening reading',
  standup: 'Team standup',
} as const

/** The title of one-off `index` (1-based, zero-padded so title order is index order). */
export function eventsTableOneOffTitle(index: number): string {
  return `One-off ${String(index).padStart(2, '0')}`
}

/** Upcoming one-offs `seedEventsTableUser` adds, a day apart from tomorrow. */
export const EVENTS_TABLE_ONE_OFFS = 21

/**
 * What `seedEventsTableUser` puts in Past, latest first: a one-off already
 * done though it is still ahead, two one-offs behind now (one done), and a
 * series whose end has passed.
 */
export const EVENTS_TABLE_PAST_TITLES = {
  early: 'Packed early',
  checkup: 'Annual checkup',
  swap: 'Book swap',
  course: 'Spring course',
} as const

/** What `seedEventsTableUser` made: the user and the ids a spec drives. */
export interface EventsTableUser {
  readonly id: string
  readonly seriesIds: Readonly<Record<keyof typeof EVENTS_TABLE_TITLES, string>>
  readonly firstOneOffId: string
}

const WEEKS_PAST_GENERATION_WINDOW = 10
const MS_PER_HOUR = 3_600_000
const MS_PER_MINUTE = 60_000
const MOBILITY_START_MINUTES = 7 * 60
const READING_START_MINUTES = 21 * 60
const STANDUP_START_MINUTES = 9 * 60 + 30
const MOBILITY_DURATION_MIN = 30
const READING_DURATION_MIN = 20
const STANDUP_DURATION_MIN = 15
const MOBILITY_TARGET = 3
const READING_TARGET = 5
// Every series' next session is past the first one-offs, so "When" puts One-off 01 first.
const NEXT_SESSION_DAYS = 8
const MON_WED_FRI = [1, 3, 5]
const WEEKDAYS = [1, 2, 3, 4, 5]
// Mobility met its target in each of the two weeks before this one: a 2-week streak.
const STREAK_WEEKS = 2
// Past: the done one-off still ahead, the two behind now, and the ended series' last two sessions.
const EARLY_DAYS_AHEAD = 2
const CHECKUP_DAYS_AGO = 3
const SWAP_DAYS_AGO = 6
const COURSE_LAST_DAYS_AGO = 14
const COURSE_DURATION_MIN = 60
const COURSE_START_MINUTES = 18 * 60

/**
 * A fresh user (unique id, finished first run, answered sharing step) owning
 * a full Events list: Upcoming holds `EVENTS_TABLE_ONE_OFFS` one-offs a day
 * apart from tomorrow; Recurring holds two habits (tracked series) and one
 * untracked series; Past holds `EVENTS_TABLE_PAST_TITLES`. Mobility met its
 * weekly target in each of the two weeks before this one and has one session
 * done this week. Every running series has one pending session next week and
 * a `generatedThrough` past the 8-week window, so the page's generation sweep
 * adds nothing. Its own user, so a spec can toggle tracking without touching
 * rows another spec reads; delete it with `deleteUser`.
 */
export async function seedEventsTableUser(): Promise<EventsTableUser> {
  const id = `e2e-events-${randomUUID()}`
  const now = new Date()
  await db.insert(schema.users).values({
    id,
    email: `${id}@example.test`,
    name: 'E2E Events',
    username: `ev_${id.slice(-8).replace(/-/g, '0')}`,
    firstRunDoneAt: now,
  })
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: now })

  const noon = seededNoon(now)
  const sunday = noon.getTime() - noon.getUTCDay() * DAY_MS - NOON_UTC_HOUR * MS_PER_HOUR
  const generatedThrough = new Date(
    noon.getTime() + WEEKS_PAST_GENERATION_WINDOW * DAYS_PER_WEEK * DAY_MS,
  )
  const seriesIds = { mobility: randomUUID(), reading: randomUUID(), standup: randomUUID() }
  const courseId = randomUUID()
  const courseLast = new Date(
    noon.getTime() - COURSE_LAST_DAYS_AGO * DAY_MS - NOON_UTC_HOUR * MS_PER_HOUR,
  )
  const courseStart = (daysBefore: number): Date =>
    new Date(courseLast.getTime() - daysBefore * DAY_MS + COURSE_START_MINUTES * MS_PER_MINUTE)
  const common = { userId: id, timeZone: 'UTC', generatedThrough } as const
  await db.insert(schema.eventSeries).values([
    {
      ...common,
      id: seriesIds.mobility,
      title: EVENTS_TABLE_TITLES.mobility,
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
      id: seriesIds.reading,
      title: EVENTS_TABLE_TITLES.reading,
      color: '#6366f1',
      tracked: true,
      weeklyTarget: READING_TARGET,
      freq: 'daily',
      startMinutes: READING_START_MINUTES,
      durationMin: READING_DURATION_MIN,
    },
    {
      ...common,
      id: seriesIds.standup,
      title: EVENTS_TABLE_TITLES.standup,
      freq: 'weekly',
      weekdays: WEEKDAYS,
      startMinutes: STANDUP_START_MINUTES,
      durationMin: STANDUP_DURATION_MIN,
    },
    {
      ...common,
      id: courseId,
      title: EVENTS_TABLE_PAST_TITLES.course,
      freq: 'weekly',
      weekdays: [courseLast.getUTCDay()],
      startMinutes: COURSE_START_MINUTES,
      durationMin: COURSE_DURATION_MIN,
      // Ended the day after its last session.
      until: new Date(courseLast.getTime() + DAY_MS),
    },
  ])

  const occurrence = (
    seriesId: string,
    title: string,
    startAt: Date,
    durationMin: number,
    tracked: boolean,
  ): typeof schema.events.$inferInsert => ({
    userId: id,
    seriesId,
    title,
    startAt,
    endAt: new Date(startAt.getTime() + durationMin * MS_PER_MINUTE),
    tracked,
  })
  const mobility = (startAt: Date): typeof schema.events.$inferInsert => ({
    ...occurrence(
      seriesIds.mobility,
      EVENTS_TABLE_TITLES.mobility,
      startAt,
      MOBILITY_DURATION_MIN,
      true,
    ),
    status: 'completed',
  })
  const streakSessions = Array.from({ length: STREAK_WEEKS }, (_, back) =>
    MON_WED_FRI.map((weekday) =>
      mobility(
        new Date(
          sunday -
            (back + 1) * DAYS_PER_WEEK * DAY_MS +
            weekday * DAY_MS +
            MOBILITY_START_MINUTES * MS_PER_MINUTE,
        ),
      ),
    ),
  ).flat()
  const nextWeek = (startMinutes: number): Date =>
    new Date(sunday + NEXT_SESSION_DAYS * DAY_MS + startMinutes * MS_PER_MINUTE)
  const oneOffs = Array.from({ length: EVENTS_TABLE_ONE_OFFS }, (_, index) => {
    const startAt = new Date(noon.getTime() + (index + 1) * DAY_MS)
    return {
      id: randomUUID(),
      userId: id,
      title: eventsTableOneOffTitle(index + 1),
      startAt,
      endAt: new Date(startAt.getTime() + HALF_HOUR_MS),
    }
  })
  const pastOneOff = (
    title: string,
    daysFromNoon: number,
    status: 'pending' | 'completed',
  ): typeof schema.events.$inferInsert => {
    const startAt = new Date(noon.getTime() + daysFromNoon * DAY_MS)
    return { userId: id, title, startAt, endAt: new Date(startAt.getTime() + HALF_HOUR_MS), status }
  }
  await db.insert(schema.events).values([
    pastOneOff(EVENTS_TABLE_PAST_TITLES.early, EARLY_DAYS_AHEAD, 'completed'),
    pastOneOff(EVENTS_TABLE_PAST_TITLES.checkup, -CHECKUP_DAYS_AGO, 'pending'),
    pastOneOff(EVENTS_TABLE_PAST_TITLES.swap, -SWAP_DAYS_AGO, 'completed'),
    ...[DAYS_PER_WEEK, 0].map((daysBefore) =>
      occurrence(
        courseId,
        EVENTS_TABLE_PAST_TITLES.course,
        courseStart(daysBefore),
        COURSE_DURATION_MIN,
        false,
      ),
    ),
    ...streakSessions,
    // This week's one completed session, at the week's first instant: inside the
    // week and never after now on any weekday or hour, so it is never a next start.
    mobility(new Date(sunday)),
    occurrence(
      seriesIds.mobility,
      EVENTS_TABLE_TITLES.mobility,
      nextWeek(MOBILITY_START_MINUTES),
      MOBILITY_DURATION_MIN,
      true,
    ),
    occurrence(
      seriesIds.reading,
      EVENTS_TABLE_TITLES.reading,
      nextWeek(READING_START_MINUTES),
      READING_DURATION_MIN,
      true,
    ),
    occurrence(
      seriesIds.standup,
      EVENTS_TABLE_TITLES.standup,
      nextWeek(STANDUP_START_MINUTES),
      STANDUP_DURATION_MIN,
      false,
    ),
    ...oneOffs,
  ])
  const [firstOneOff] = oneOffs
  if (!firstOneOff) throw new Error('seedEventsTableUser seeds at least one one-off')
  return { id, seriesIds, firstOneOffId: firstOneOff.id }
}

/** Two made-up weekly series on different weekdays, so they can merge (cybond-specs#57). */
export const MERGE_PAIR_TITLES = { laps: 'Swim laps', drills: 'Swim drills' } as const
const LAPS_WEEKDAY = 2
const DRILLS_WEEKDAY = 4
const LAPS_START_MINUTES = 7 * 60
const DRILLS_START_MINUTES = 7 * 60 + 30
const LAPS_DURATION_MIN = 30
const DRILLS_DURATION_MIN = 45

/**
 * Adds the two `MERGE_PAIR_TITLES` series to `userId`: laps on Tuesdays, drills
 * on Thursdays, each with one pending session next week (drills' is fixed) and
 * laps with one completed session last week. With `sameStart`, drills instead
 * run when laps do; with `fromGoogle`, laps came from an imported Google
 * calendar. Returns the series ids.
 */
export async function seedMergePair(
  userId: string,
  {
    sameStart = false,
    fromGoogle = false,
  }: { readonly sameStart?: boolean; readonly fromGoogle?: boolean } = {},
): Promise<Readonly<Record<keyof typeof MERGE_PAIR_TITLES, string>>> {
  const noon = seededNoon()
  const sunday = noon.getTime() - noon.getUTCDay() * DAY_MS - NOON_UTC_HOUR * MS_PER_HOUR
  const generatedThrough = new Date(
    noon.getTime() + WEEKS_PAST_GENERATION_WINDOW * DAYS_PER_WEEK * DAY_MS,
  )
  const ids = { laps: randomUUID(), drills: randomUUID() }
  const drillsDay = sameStart ? LAPS_WEEKDAY : DRILLS_WEEKDAY
  const drillsStart = sameStart ? LAPS_START_MINUTES : DRILLS_START_MINUTES
  const common = { userId, timeZone: 'UTC', generatedThrough, freq: 'weekly' } as const
  await db.insert(schema.eventSeries).values([
    {
      ...common,
      id: ids.laps,
      title: MERGE_PAIR_TITLES.laps,
      weekdays: [LAPS_WEEKDAY],
      startMinutes: LAPS_START_MINUTES,
      durationMin: LAPS_DURATION_MIN,
    },
    {
      ...common,
      id: ids.drills,
      title: MERGE_PAIR_TITLES.drills,
      weekdays: [drillsDay],
      startMinutes: drillsStart,
      durationMin: DRILLS_DURATION_MIN,
    },
  ])
  const session = (
    seriesId: string,
    title: string,
    weekOffset: number,
    weekday: number,
    startMinutes: number,
    durationMin: number,
  ): typeof schema.events.$inferInsert => {
    const startAt = new Date(
      sunday + (weekOffset * DAYS_PER_WEEK + weekday) * DAY_MS + startMinutes * MS_PER_MINUTE,
    )
    return {
      userId,
      seriesId,
      title,
      startAt,
      endAt: new Date(startAt.getTime() + durationMin * MS_PER_MINUTE),
    }
  }
  const laps = (weekOffset: number): typeof schema.events.$inferInsert =>
    session(
      ids.laps,
      MERGE_PAIR_TITLES.laps,
      weekOffset,
      LAPS_WEEKDAY,
      LAPS_START_MINUTES,
      LAPS_DURATION_MIN,
    )
  await db.insert(schema.events).values([
    { ...laps(-1), status: 'completed' },
    laps(1),
    {
      ...session(
        ids.drills,
        MERGE_PAIR_TITLES.drills,
        1,
        drillsDay,
        drillsStart,
        DRILLS_DURATION_MIN,
      ),
      fixed: true,
    },
  ])
  if (fromGoogle) {
    const calendarId = 'swim-club'
    const googleEventId = 'swim-laps'
    await db
      .update(schema.eventSeries)
      .set({ wasImported: true, importFrom: [{ key: googleEventId }] })
      .where(eq(schema.eventSeries.id, ids.laps))
    await db.insert(schema.googleImportCalendars).values({
      userId,
      calendarId,
      summary: 'Swim club',
      accessRole: 'owner',
      selected: true,
    })
    await db.insert(schema.googleEventLinks).values({
      userId,
      calendarId,
      googleEventId,
      kind: 'series',
      seriesId: ids.laps,
      etag: 'laps-1',
    })
  }
  return ids
}

/** What `seedKeptFixedUser` made: the user, its one series and that series' occurrences. */
export interface KeptFixedUser {
  readonly id: string
  readonly seriesId: string
  /** 00:00 UTC of the seeding day; every occurrence is a whole number of days from it. */
  readonly dayStartMs: number
  /** The completed occurrence behind now. */
  readonly pastId: string
  /** The upcoming occurrence the person marked fixed on its own. */
  readonly fixedId: string
  readonly fixedStartAt: Date
  /** The upcoming occurrences that are not fixed. */
  readonly freeIds: readonly string[]
}

export const KEPT_FIXED_TITLE = 'Evening walk'
export const KEPT_FIXED_START_MINUTES = 10 * 60
export const KEPT_FIXED_DURATION_MIN = 60
/** Days from the seeding day: one behind now, then three upcoming, a week apart. */
export const KEPT_FIXED_PAST_DAY = -5
export const KEPT_FIXED_FREE_DAYS = [2, 16] as const
export const KEPT_FIXED_DAY = 9

/**
 * A fresh user (unique id, finished first run, answered sharing step) owning
 * one weekly UTC series that is NOT fixed, with a completed occurrence behind
 * now and three upcoming ones, the middle of which is fixed on its own (#285).
 * The mark sits past the 8-week window, so a page's generation sweep adds
 * nothing before the spec acts. Its own user, because a rule edit regenerates
 * the coming eight weeks; delete it with `deleteUser`.
 */
export async function seedKeptFixedUser(): Promise<KeptFixedUser> {
  const id = `e2e-kept-${randomUUID()}`
  const now = new Date()
  await db.insert(schema.users).values({
    id,
    email: `${id}@example.test`,
    name: 'E2E Kept',
    username: `kf_${id.slice(-8).replace(/-/g, '0')}`,
    firstRunDoneAt: now,
  })
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: now })

  const noon = seededNoon(now)
  const dayStartMs = noon.getTime() - NOON_UTC_HOUR * MS_PER_HOUR
  const startOn = (day: number): Date =>
    new Date(dayStartMs + day * DAY_MS + KEPT_FIXED_START_MINUTES * MS_PER_MINUTE)
  const seriesId = randomUUID()
  await db.insert(schema.eventSeries).values({
    id: seriesId,
    userId: id,
    title: KEPT_FIXED_TITLE,
    timeZone: 'UTC',
    freq: 'weekly',
    weekdays: [startOn(KEPT_FIXED_DAY).getUTCDay()],
    startMinutes: KEPT_FIXED_START_MINUTES,
    durationMin: KEPT_FIXED_DURATION_MIN,
    generatedThrough: new Date(
      noon.getTime() + WEEKS_PAST_GENERATION_WINDOW * DAYS_PER_WEEK * DAY_MS,
    ),
  })
  const occurrence = (day: number): typeof schema.events.$inferInsert => ({
    id: randomUUID(),
    userId: id,
    seriesId,
    title: KEPT_FIXED_TITLE,
    startAt: startOn(day),
    endAt: new Date(startOn(day).getTime() + KEPT_FIXED_DURATION_MIN * MS_PER_MINUTE),
  })
  const past = { ...occurrence(KEPT_FIXED_PAST_DAY), status: 'completed' as const }
  const fixed = { ...occurrence(KEPT_FIXED_DAY), fixed: true }
  const free = KEPT_FIXED_FREE_DAYS.map(occurrence)
  await db.insert(schema.events).values([past, fixed, ...free])
  return {
    id,
    seriesId,
    dayStartMs,
    pastId: past.id as string,
    fixedId: fixed.id as string,
    fixedStartAt: startOn(KEPT_FIXED_DAY),
    freeIds: free.map((row) => row.id as string),
  }
}

/** Every event `userId` owns, earliest first. */
export async function eventsOfUser(userId: string): Promise<StoredUserEvent[]> {
  return db
    .select(STORED_EVENT_COLUMNS)
    .from(schema.events)
    .where(eq(schema.events.userId, userId))
    .orderBy(asc(schema.events.startAt))
}

/** Every series `userId` owns. */
export async function seriesOfUser(userId: string): Promise<StoredSeries[]> {
  return db
    .select(STORED_SERIES_COLUMNS)
    .from(schema.eventSeries)
    .where(eq(schema.eventSeries.userId, userId))
}

/** What makes a stored series a habit. */
export interface StoredHabit {
  readonly title: string
  readonly tracked: boolean
  readonly weeklyTarget: number | null
}

/** Every series `userId` owns, by its habit fields. */
export async function habitsOfUser(userId: string): Promise<StoredHabit[]> {
  return db
    .select({
      title: schema.eventSeries.title,
      tracked: schema.eventSeries.tracked,
      weeklyTarget: schema.eventSeries.weeklyTarget,
    })
    .from(schema.eventSeries)
    .where(eq(schema.eventSeries.userId, userId))
}

/** The stored `tracked` flags of a series and of an event, read back for a spec. */
export async function trackedFlags(
  seriesId: string,
  eventId: string,
): Promise<{ readonly series: boolean | undefined; readonly event: boolean | undefined }> {
  const [series] = await db
    .select({ tracked: schema.eventSeries.tracked })
    .from(schema.eventSeries)
    .where(eq(schema.eventSeries.id, seriesId))
  const [event] = await db
    .select({ tracked: schema.events.tracked })
    .from(schema.events)
    .where(eq(schema.events.id, eventId))
  return { series: series?.tracked, event: event?.tracked }
}

/** Title of the conversation `seedLongConversation` inserts. */
export const LONG_CONVERSATION_TITLE = 'A long planning thread'
const LONG_CONVERSATION_EXCHANGES = 20
const MESSAGE_SPACING_MS = 1_000

/**
 * A general conversation for `userId` whose history is several screens tall,
 * so a spec can tell the chat surface fills the shell (its message list
 * scrolls) from one that grows with its history (the shell's `main` scrolls).
 * Returns the conversation id; `deleteUser` removes it with the user.
 */
export async function seedLongConversation(userId: string): Promise<string> {
  const id = randomUUID()
  await db
    .insert(schema.conversations)
    .values({ id, userId, type: 'general', title: LONG_CONVERSATION_TITLE })
  const start = Date.now() - LONG_CONVERSATION_EXCHANGES * 2 * MESSAGE_SPACING_MS
  await db.insert(schema.messages).values(
    Array.from({ length: LONG_CONVERSATION_EXCHANGES * 2 }, (_, index) => ({
      conversationId: id,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content:
        index % 2 === 0
          ? `Question ${index / 2 + 1}: where does my week have room?`
          : `Answer ${(index - 1) / 2 + 1}: Thursday afternoon has a free hour after lunch.`,
      createdAt: new Date(start + index * MESSAGE_SPACING_MS),
    })),
  )
  return id
}

/** Title of the conversation `seedShortConversation` inserts. */
export const SHORT_CONVERSATION_TITLE = 'Logging my numbers'

/**
 * A general conversation for `userId` with one exchange, short enough that a
 * card Cy draws next stays on screen. Returns the conversation id;
 * `deleteUser` removes it with the user.
 */
export async function seedShortConversation(userId: string): Promise<string> {
  const id = randomUUID()
  await db
    .insert(schema.conversations)
    .values({ id, userId, type: 'general', title: SHORT_CONVERSATION_TITLE })
  await recordChatExchange(id, 'Can you keep my log up to date?', 'Yes. Tell me a number.')
  return id
}

/** Title of the conversation `seedUnansweredTurn` inserts. */
export const UNANSWERED_TURN_TITLE = 'Fitting in a long run'

/**
 * A general conversation for `userId` whose newest row is a question sent
 * just now, as `/api/chat` leaves it while the reply is still being generated
 * (#899). Returns the conversation id; `deleteUser` removes it with the user.
 */
export async function seedUnansweredTurn(userId: string, question: string): Promise<string> {
  const id = randomUUID()
  await db
    .insert(schema.conversations)
    .values({ id, userId, type: 'general', title: UNANSWERED_TURN_TITLE })
  await db
    .insert(schema.messages)
    .values({ conversationId: id, role: 'user', content: question, createdAt: new Date() })
  return id
}

/** Stores Cy's reply to the newest question, as `/api/chat` does when a turn lands. */
export async function recordChatReply(conversationId: string, replyText: string): Promise<void> {
  await db
    .insert(schema.messages)
    .values({ conversationId, role: 'assistant', content: replyText, createdAt: new Date() })
}

/** Titles of the events `seedReflectionUser` puts on today, in time order. */
export const REFLECTION_EVENT_TITLES = {
  walk: 'Reflection morning walk',
  read: 'Reflection evening reading',
  gym: 'Reflection gym session',
} as const

/** A fresh reflection user and the ids of today's two tracked events. */
export interface ReflectionUser {
  readonly id: string
  readonly walkId: string
  readonly gymId: string
}

/** The session check-in `seedReflectionUser` stores for the gym event. */
export const REFLECTION_SESSION_RESULTS = [{ itemId: 'warm-up', status: 'done' }] as const

/**
 * A fresh user for the day check-in (cybond-specs#29): first run done and the
 * sharing step answered (so neither covers the page), no tokens, and three
 * events today (UTC): a tracked walk, an untracked reading block (#798: the
 * day check-in lists tracked events only, so it never shows there), and a
 * tracked gym session that already has a detailed session check-in (a row
 * WITH a route), which the day must show read-only and never overwrite.
 * Delete it with `deleteUser`.
 */
export async function seedReflectionUser(): Promise<ReflectionUser> {
  const { id } = await seedNewUser()
  await db.update(schema.users).set({ firstRunDoneAt: new Date() }).where(eq(schema.users.id, id))
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: new Date() })
  const noon = seededNoon()
  const at = (offsetMs: number): Date => new Date(noon.getTime() + offsetMs)
  const [walk, , gym] = await db
    .insert(schema.events)
    .values([
      {
        userId: id,
        title: REFLECTION_EVENT_TITLES.walk,
        startAt: at(-TWO_HOURS_MS),
        endAt: at(-TWO_HOURS_MS + HALF_HOUR_MS),
        tracked: true,
      },
      { userId: id, title: REFLECTION_EVENT_TITLES.read, startAt: noon, endAt: at(HALF_HOUR_MS) },
      {
        userId: id,
        title: REFLECTION_EVENT_TITLES.gym,
        startAt: at(TWO_HOURS_MS),
        endAt: at(TWO_HOURS_MS + SESSION_LENGTH_MS),
        details: [{ id: 'plan', kind: 'exercise', plan: SEEDED_SESSION_PLAN, shared: false }],
        tracked: true,
      },
    ])
    .returning({ id: schema.events.id })
  if (!walk || !gym) throw new Error('seedReflectionUser: events were not inserted')
  await db.insert(schema.checkIns).values({
    userId: id,
    eventId: gym.id,
    routeId: 'main',
    occurredAt: at(TWO_HOURS_MS),
    results: [...REFLECTION_SESSION_RESULTS],
  })
  return { id, walkId: walk.id, gymId: gym.id }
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

/** A stored day rating (cybond-specs#34), as `dayRatingsOf` reads it back. */
export interface StoredDayRating {
  readonly date: string
  readonly rating: number
}

/** Every day rating of a user, oldest day first. */
export async function dayRatingsOf(userId: string): Promise<StoredDayRating[]> {
  return db
    .select({ date: schema.dayRatings.date, rating: schema.dayRatings.rating })
    .from(schema.dayRatings)
    .where(eq(schema.dayRatings.userId, userId))
    .orderBy(asc(schema.dayRatings.date))
}

/** Moves a user's sign-up instant back, so earlier days are theirs to have missed. */
export async function setSignedUpAt(userId: string, createdAt: Date): Promise<void> {
  await db.update(schema.users).set({ createdAt }).where(eq(schema.users.id, userId))
}

/** Stores one day rating directly (a day the UI may no longer reach), with a note if given. */
export async function seedDayRating(
  userId: string,
  date: string,
  rating: number,
  note: string | null = null,
): Promise<void> {
  await db.insert(schema.dayRatings).values({ userId, date, rating, note })
}

/** A user's stored private note for one day; null when the day has none (or no row). */
export async function dayNoteOf(userId: string, date: string): Promise<string | null> {
  const [row] = await db
    .select({ note: schema.dayRatings.note })
    .from(schema.dayRatings)
    .where(and(eq(schema.dayRatings.userId, userId), eq(schema.dayRatings.date, date)))
  return row?.note ?? null
}

/** Sets a user's private birth year directly (null clears it). */
export async function setBirthYearOf(userId: string, birthYear: number | null): Promise<void> {
  await db.update(schema.users).set({ birthYear }).where(eq(schema.users.id, userId))
}

/**
 * Runs the app's own goal-create batch (`writeNewGoal`, src/server/goal-writes.ts)
 * against this database, so a spec can prove its all-or-nothing behaviour.
 */
export async function writeGoalBatch(plan: GoalWritePlan & { startedOn: string }): Promise<void> {
  await writeNewGoal(db, plan)
}

/** A goal's `updated_at` to the microsecond, as an edit reads it; any time when there is none. */
export async function goalAsRead(goalId: string): Promise<string> {
  const [row] = await db
    .select({ asRead: sql<string>`${schema.goals.updatedAt}::text` })
    .from(schema.goals)
    .where(eq(schema.goals.id, goalId))
  return row?.asRead ?? 'epoch'
}

/**
 * Runs the app's own goal-edit batch (`writeGoalEdit`) against this database, on
 * the goal as it is now; false when it was not there to edit and nothing was written.
 */
export async function goalEditBatch(plan: Omit<GoalEditPlan, 'asRead'>): Promise<boolean> {
  return writeGoalEdit(db, { ...plan, asRead: await goalAsRead(plan.goalId) })
}

/** Archives a goal, or restores it, as `archiveGoal` stores it. */
export async function archiveGoalRow(goalId: string, archived: boolean): Promise<void> {
  await db
    .update(schema.goals)
    .set({ archivedAt: archived ? new Date() : null })
    .where(eq(schema.goals.id, goalId))
}

export interface StoredGoalTarget {
  readonly id: string
  readonly label: string
  readonly baseline: number | null
  readonly createdAt: Date
}

/** A goal's targets as stored, in display order. */
export async function goalTargetRows(goalId: string): Promise<StoredGoalTarget[]> {
  return db
    .select({
      id: schema.goalTargets.id,
      label: schema.goalTargets.label,
      baseline: schema.goalTargets.baseline,
      createdAt: schema.goalTargets.createdAt,
    })
    .from(schema.goalTargets)
    .where(eq(schema.goalTargets.goalId, goalId))
    .orderBy(asc(schema.goalTargets.position))
}

/** Runs the app's own one-statement bulk move (`moveEventRows`, #176). */
export async function moveEventsAsApp(plan: EventMovePlan): Promise<readonly string[]> {
  const rows = await moveEventRows(db, plan)
  return rows.map((r) => r.id)
}

export interface StoredEventTimes {
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly reminderSentAt: Date | null
}

/** Seeds one timed event for `userId`, its reminder already sent; `fixed` can't be moved. */
export async function seedTimedEvent(
  userId: string,
  title: string,
  startAt: Date,
  endAt: Date,
  fixed = false,
): Promise<string> {
  const [row] = await db
    .insert(schema.events)
    .values({ userId, title, startAt, endAt, fixed, reminderSentAt: startAt })
    .returning({ id: schema.events.id })
  return row!.id
}

/** An event's stored start, end and reminder mark. */
export async function readEventTimes(id: string): Promise<StoredEventTimes | undefined> {
  const [row] = await db
    .select({
      startAt: schema.events.startAt,
      endAt: schema.events.endAt,
      reminderSentAt: schema.events.reminderSentAt,
    })
    .from(schema.events)
    .where(eq(schema.events.id, id))
  return row
}

export interface GoalRowCounts {
  readonly goals: number
  readonly measures: number
  readonly targets: number
}

/**
 * A fresh user for the goals spec: a generated username, no goals, the first
 * run stamped done (or `/calendar` would show it) and the sharing step answered
 * (or its modal covers every page). Delete with `deleteUser`.
 */
export async function seedGoalsUser(): Promise<{ readonly id: string }> {
  const { id } = await seedNewUser()
  await db.update(schema.users).set({ firstRunDoneAt: new Date() }).where(eq(schema.users.id, id))
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: new Date() })
  return { id }
}

/** A goal's stored "Friends see" level; undefined when there is no such goal. */
export async function goalShareLevel(
  goalId: string,
): Promise<(typeof schema.goals.$inferSelect)['shareLevel'] | undefined> {
  const [row] = await db
    .select({ shareLevel: schema.goals.shareLevel })
    .from(schema.goals)
    .where(eq(schema.goals.id, goalId))
  return row?.shareLevel
}

export interface RunningGoalSeed {
  readonly title: string
  readonly measureName: string
  readonly archived: boolean
}

export interface SeededRunningGoal {
  readonly goalId: string
  readonly measureId: string
}

/** Days before today, and km, of the seeded runs: four weeks of history. */
export const RUNNING_GOAL_ENTRIES: readonly (readonly [number, number])[] = [
  [27, 5],
  [24, 9],
  [20, 12],
  [17, 6],
  [13, 10],
  [10, 14],
  [6, 7],
  [3, 11],
]
const RUNNING_GOAL_START_DAYS_AGO = 28
const RUNNING_GOAL_WEEKLY_KM = 30
const RUNNING_GOAL_EACH_RUN_KM = 8

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10)
}

/**
 * A distance goal started four weeks ago through the app's own create batch,
 * with a weekly total target (bars) and an each-run target (points), and eight
 * runs on it, so both chart shapes and judged history render. `archived` sets
 * `archived_at`, for the list's Archived section and the Restore view.
 */
export async function seedRunningGoal(
  userId: string,
  seed: RunningGoalSeed,
): Promise<SeededRunningGoal> {
  const goalId = randomUUID()
  const measureId = randomUUID()
  const target = {
    measureId,
    comparator: null,
    valueHi: null,
    baseline: null,
    startsOn: null,
    dueOn: null,
  } as const
  await writeNewGoal(db, {
    userId,
    goalId,
    title: seed.title,
    startedOn: daysAgo(RUNNING_GOAL_START_DAYS_AGO),
    measures: [{ id: measureId, name: seed.measureName, dimension: 'distance', freeUnit: null }],
    targets: [
      {
        ...target,
        label: 'Weekly distance',
        kind: 'above',
        window: 'week',
        aggregation: 'sum',
        value: RUNNING_GOAL_WEEKLY_KM,
      },
      {
        ...target,
        label: 'Each run',
        kind: 'above',
        window: 'entry',
        aggregation: 'latest',
        value: RUNNING_GOAL_EACH_RUN_KM,
      },
    ],
    now: new Date(),
  })
  await db.insert(schema.measureEntries).values(
    RUNNING_GOAL_ENTRIES.map(([days, km]) => ({
      userId,
      measureId,
      value: km,
      localDate: daysAgo(days),
      occurredAt: new Date(`${daysAgo(days)}T${NOON_UTC_HOUR}:00:00Z`),
      source: 'manual' as const,
    })),
  )
  if (seed.archived) {
    await db
      .update(schema.goals)
      .set({ archivedAt: new Date() })
      .where(and(eq(schema.goals.id, goalId), eq(schema.goals.userId, userId)))
  }
  return { goalId, measureId }
}

/** Logs one manual entry on a user's measure, at noon UTC on `localDate`. */
export async function addMeasureEntry(
  userId: string,
  measureId: string,
  value: number,
  localDate: string,
): Promise<void> {
  await db.insert(schema.measureEntries).values({
    userId,
    measureId,
    value,
    localDate,
    occurredAt: new Date(`${localDate}T${NOON_UTC_HOUR}:00:00Z`),
    source: 'manual',
  })
}

/**
 * Deletes one of a user's measures in a statement of its own, which commits on
 * return, so a deferred foreign key is checked before this resolves.
 */
export async function deleteMeasure(userId: string, measureId: string): Promise<void> {
  await db
    .delete(schema.measures)
    .where(and(eq(schema.measures.id, measureId), eq(schema.measures.userId, userId)))
}

/** Gives a user a measure that no goal and no entry refers to. */
export async function seedUnusedMeasure(userId: string, name: string): Promise<void> {
  await db.insert(schema.measures).values({ userId, name, dimension: 'distance' })
}

/** How many measure entries a user has. */
export async function measureEntryCount(userId: string): Promise<number> {
  return db.$count(schema.measureEntries, eq(schema.measureEntries.userId, userId))
}

/** One `measure_entries` row as a spec reads it back. */
export interface StoredMeasureEntry {
  readonly measureId: string
  readonly value: number
  readonly localDate: string
  readonly source: string
}

/** A user's measure entries, oldest first. */
export async function measureEntriesOf(userId: string): Promise<StoredMeasureEntry[]> {
  return db
    .select({
      measureId: schema.measureEntries.measureId,
      value: schema.measureEntries.value,
      localDate: schema.measureEntries.localDate,
      source: schema.measureEntries.source,
    })
    .from(schema.measureEntries)
    .where(eq(schema.measureEntries.userId, userId))
    .orderBy(asc(schema.measureEntries.createdAt))
}

/** How many goal, measure and target rows a user has. */
export async function goalRowCounts(userId: string): Promise<GoalRowCounts> {
  const [goals, measures, targets] = await Promise.all([
    db.$count(schema.goals, eq(schema.goals.userId, userId)),
    db.$count(schema.measures, eq(schema.measures.userId, userId)),
    db.$count(schema.goalTargets, eq(schema.goalTargets.userId, userId)),
  ])
  return { goals, measures, targets }
}

export interface ConstraintDeferral {
  readonly deferrable: boolean
  readonly deferred: boolean
}

/** `pg_constraint`'s `condeferrable` and `condeferred` for one named constraint, or null. */
export async function constraintDeferral(name: string): Promise<ConstraintDeferral | null> {
  const result = await db.execute<{ condeferrable: boolean; condeferred: boolean }>(
    sql`SELECT condeferrable, condeferred FROM pg_constraint WHERE conname = ${name}`,
  )
  const row = result.rows[0]
  return row ? { deferrable: row.condeferrable, deferred: row.condeferred } : null
}

export interface CheckInGoalSeed {
  /** The occurrence carries a one-item plan, so it is checked in on its session page. */
  readonly session: boolean
  /** Link the series to the goal, asking for the distance, here instead of in the UI. */
  readonly linked: boolean
}

export interface SeededCheckInGoal {
  readonly goalId: string
  readonly measureId: string
  readonly seriesId: string
  readonly eventId: string
}

/** The habit `seedCheckInGoal` puts on today, and the goal's measure. */
export const CHECK_IN_GOAL = {
  title: 'Weekly running',
  measure: 'Run distance',
  habit: 'Morning run',
} as const
const CHECK_IN_GOAL_WEEKLY_KM = 30
const CHECK_IN_GOAL_START_DAYS_AGO = 7
const CHECK_IN_RUN_MINUTES = 30
const MINUTE_MS = 60 * 1000
// Past every generation window, so a page load adds no occurrence of its own.
const NEVER_GENERATE_DAYS = 400

/** A one-item plan: the run, done or not. */
const CHECK_IN_RUN_PLAN: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [{ id: 'run', name: 'Easy run', dose: { kind: 'duration', minutes: 30 }, cues: [] }],
    },
  ],
}

/**
 * cybond-specs#39 slice 2: a weekly running-distance goal (no entries) and a
 * "Morning run" weekly series with one occurrence today at 00:00 UTC, so it has
 * started whenever the spec runs and its day is today. Both are tracked (#798),
 * as a series made in the app is. Without `session` it is a plain event the
 * /check-in day check-in answers; with it, a session.
 */
export async function seedCheckInGoal(
  userId: string,
  seed: CheckInGoalSeed,
): Promise<SeededCheckInGoal> {
  const goalId = randomUUID()
  const measureId = randomUUID()
  await writeNewGoal(db, {
    userId,
    goalId,
    title: CHECK_IN_GOAL.title,
    startedOn: daysAgo(CHECK_IN_GOAL_START_DAYS_AGO),
    measures: [
      { id: measureId, name: CHECK_IN_GOAL.measure, dimension: 'distance', freeUnit: null },
    ],
    targets: [
      {
        measureId,
        label: 'Weekly distance',
        kind: 'above',
        window: 'week',
        aggregation: 'sum',
        comparator: null,
        value: CHECK_IN_GOAL_WEEKLY_KM,
        valueHi: null,
        baseline: null,
        startsOn: null,
        dueOn: null,
      },
    ],
    now: new Date(),
  })
  const startAt = new Date(`${daysAgo(0)}T00:00:00Z`)
  const endAt = new Date(startAt.getTime() + CHECK_IN_RUN_MINUTES * MINUTE_MS)
  const details = seed.session
    ? [{ id: 'plan', kind: 'exercise' as const, plan: CHECK_IN_RUN_PLAN, shared: false }]
    : []
  const [series] = await db
    .insert(schema.eventSeries)
    .values({
      userId,
      title: CHECK_IN_GOAL.habit,
      freq: 'weekly',
      weekdays: [startAt.getUTCDay()],
      startMinutes: 0,
      durationMin: CHECK_IN_RUN_MINUTES,
      timeZone: 'UTC',
      details,
      tracked: true,
      generatedThrough: new Date(Date.now() + NEVER_GENERATE_DAYS * DAY_MS),
    })
    .returning({ id: schema.eventSeries.id })
  if (series === undefined) throw new Error('Could not seed the Morning run series')
  const [event] = await db
    .insert(schema.events)
    .values({
      userId,
      title: CHECK_IN_GOAL.habit,
      startAt,
      endAt,
      seriesId: series.id,
      details,
      tracked: true,
    })
    .returning({ id: schema.events.id })
  if (event === undefined) throw new Error('Could not seed the Morning run')
  if (seed.linked) {
    await db
      .insert(schema.goalSeriesLinks)
      .values({ goalId, userId, seriesId: series.id, promptMeasureId: measureId })
  }
  return { goalId, measureId, seriesId: series.id, eventId: event.id }
}

/** The canonical values a user's check-ins logged, oldest first. */
export async function checkInEntryValues(userId: string): Promise<number[]> {
  const rows = await db
    .select({ value: schema.measureEntries.value })
    .from(schema.measureEntries)
    .where(
      and(eq(schema.measureEntries.userId, userId), eq(schema.measureEntries.source, 'check_in')),
    )
    .orderBy(asc(schema.measureEntries.createdAt))
  return rows.map((row) => row.value)
}

/** One `user_gear` row as a spec reads it back. */
export interface StoredGear {
  readonly id: string
  readonly name: string
  readonly nameKey: string
  /** The series the item is filed under; null for none (shown under Other). */
  readonly seriesId: string | null
}

export interface GearSeed {
  readonly name: string
  /** The series to file it under; omitted for none. */
  readonly seriesId?: string
}

// A gear series' one occurrence sits a week out, and generation is marked done
// well past the window, so the Events page's sweep adds nothing to it.
const GEAR_SERIES_START_MINUTES = 7 * 60
const GEAR_SERIES_DURATION_MIN = 30
const GEAR_SERIES_GENERATED_WEEKS = 10

/**
 * A weekly series of `userId`'s titled `title`, marked "Uses gear" or not,
 * with one pending occurrence a week from today. Returns the series id.
 */
export async function seedGearSeries(
  userId: string,
  title: string,
  usesGear: boolean,
): Promise<string> {
  const noon = seededNoon()
  const [series] = await db
    .insert(schema.eventSeries)
    .values({
      userId,
      title,
      usesGear,
      freq: 'weekly',
      weekdays: [noon.getUTCDay()],
      startMinutes: GEAR_SERIES_START_MINUTES,
      durationMin: GEAR_SERIES_DURATION_MIN,
      timeZone: 'UTC',
      generatedThrough: new Date(
        noon.getTime() + GEAR_SERIES_GENERATED_WEEKS * DAYS_PER_WEEK * DAY_MS,
      ),
    })
    .returning({ id: schema.eventSeries.id })
  if (series === undefined) throw new Error(`Could not seed the series ${title}`)
  const startAt = new Date(
    noon.getTime() -
      NOON_UTC_HOUR * MS_PER_HOUR +
      DAYS_PER_WEEK * DAY_MS +
      GEAR_SERIES_START_MINUTES * MS_PER_MINUTE,
  )
  await db.insert(schema.events).values({
    userId,
    seriesId: series.id,
    title,
    startAt,
    endAt: new Date(startAt.getTime() + GEAR_SERIES_DURATION_MIN * MS_PER_MINUTE),
  })
  return series.id
}

/** Whether series `seriesId` is marked "Uses gear"; undefined when it is gone. */
export async function seriesUsesGear(seriesId: string): Promise<boolean | undefined> {
  const [row] = await db
    .select({ usesGear: schema.eventSeries.usesGear })
    .from(schema.eventSeries)
    .where(eq(schema.eventSeries.id, seriesId))
  return row?.usesGear
}

/** A user's gear rows, oldest first (the order the Me page lists them in). */
export async function gearOf(userId: string): Promise<StoredGear[]> {
  return db
    .select({
      id: schema.userGear.id,
      name: schema.userGear.name,
      nameKey: schema.userGear.nameKey,
      seriesId: schema.userGear.seriesId,
    })
    .from(schema.userGear)
    .where(eq(schema.userGear.userId, userId))
    .orderBy(asc(schema.userGear.createdAt), asc(schema.userGear.id))
}

/**
 * Gear rows for a user, written straight to the table (each name already in
 * its clean form), one millisecond apart so their order is the order given.
 */
export async function seedGear(userId: string, rows: readonly GearSeed[]): Promise<string[]> {
  const first = Date.now() - rows.length
  const inserted = await db
    .insert(schema.userGear)
    .values(
      rows.map((row, index) => ({
        userId,
        name: row.name,
        nameKey: row.name.toLowerCase(),
        seriesId: row.seriesId ?? null,
        createdAt: new Date(first + index),
      })),
    )
    .returning({ id: schema.userGear.id })
  return inserted.map((row) => row.id)
}

/** Hands a gear row to another user, as if its id had been someone else's all along. */
export async function giveGearTo(gearId: string, userId: string): Promise<void> {
  await db.update(schema.userGear).set({ userId }).where(eq(schema.userGear.id, gearId))
}

/** One event a templates spec seeds for its own user, details included. */
export interface TemplateSourceEventSeed {
  readonly title: string
  readonly startAt: Date
  readonly endAt: Date
  readonly color: string
  readonly details: readonly DetailBlock[]
  readonly tracked?: boolean
}

/** A stored event with its details, as the templates spec reads it back. */
export interface StoredEventWithDetails {
  readonly id: string
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly color: string | null
  readonly details: readonly DetailBlock[]
}

/** One `event_templates` row as a spec reads it back. */
export interface StoredEventTemplate {
  readonly id: string
  readonly name: string
  readonly title: string
  readonly durationMinutes: number
  readonly allDay: boolean
  readonly color: string | null
  readonly details: readonly DetailBlock[]
  readonly needs: readonly string[]
}

/** `needs` may be left out: the column then takes its default. */
export type EventTemplateSeed = Omit<StoredEventTemplate, 'id' | 'needs'> &
  Partial<Pick<StoredEventTemplate, 'needs'>>

/** Seeds one event, with its details, for `userId`; returns its id. */
export async function seedTemplateSourceEvent(
  userId: string,
  event: TemplateSourceEventSeed,
): Promise<string> {
  const [row] = await db
    .insert(schema.events)
    .values({ ...event, userId })
    .returning({ id: schema.events.id })
  return row!.id
}

/** Every event `userId` owns, with its details, earliest first. */
export async function eventsWithDetailsOf(userId: string): Promise<StoredEventWithDetails[]> {
  return db
    .select({
      id: schema.events.id,
      title: schema.events.title,
      startAt: schema.events.startAt,
      endAt: schema.events.endAt,
      allDay: schema.events.allDay,
      color: schema.events.color,
      details: schema.events.details,
    })
    .from(schema.events)
    .where(eq(schema.events.userId, userId))
    .orderBy(asc(schema.events.startAt))
}

/** Turns one stored event all-day over the span given (an all-day row ends at 23:59). */
export async function setEventAllDay(
  eventId: string,
  span: { readonly startAt: Date; readonly endAt: Date },
): Promise<void> {
  await db
    .update(schema.events)
    .set({ ...span, allDay: true })
    .where(eq(schema.events.id, eventId))
}

/** A user's templates, oldest first (the order the Templates page and the menu list them in). */
export async function templatesOf(userId: string): Promise<StoredEventTemplate[]> {
  return db
    .select({
      id: schema.eventTemplates.id,
      name: schema.eventTemplates.name,
      title: schema.eventTemplates.title,
      durationMinutes: schema.eventTemplates.durationMinutes,
      allDay: schema.eventTemplates.allDay,
      color: schema.eventTemplates.color,
      details: schema.eventTemplates.details,
      needs: schema.eventTemplates.needs,
    })
    .from(schema.eventTemplates)
    .where(eq(schema.eventTemplates.userId, userId))
    .orderBy(asc(schema.eventTemplates.createdAt), asc(schema.eventTemplates.id))
}

/** Templates for a user, written straight to the table, one millisecond apart in the order given. */
export async function seedTemplates(
  userId: string,
  rows: readonly EventTemplateSeed[],
): Promise<string[]> {
  const first = Date.now() - rows.length
  const inserted = await db
    .insert(schema.eventTemplates)
    .values(rows.map((row, index) => ({ ...row, userId, createdAt: new Date(first + index) })))
    .returning({ id: schema.eventTemplates.id })
  return inserted.map((row) => row.id)
}

/** Sets a user's 12/24-hour clock preference (their prefs row must exist). */
export async function setUse24h(userId: string, use24h: boolean): Promise<void> {
  await db
    .update(schema.calendarPrefs)
    .set({ use24h })
    .where(eq(schema.calendarPrefs.userId, userId))
}

/** Makes a user awake all day, so no event waits behind "Show sleeping hours" (#761). */
export async function setAwakeAllDay(userId: string): Promise<void> {
  await db
    .update(schema.calendarPrefs)
    .set({ workingHoursStart: 0, workingHoursEnd: LAST_MINUTE_OF_DAY })
    .where(eq(schema.calendarPrefs.userId, userId))
}

/** Stores one occurrence of a series' own time, as generation would have. */
export async function seedSeriesOccurrence(
  userId: string,
  seriesId: string,
  title: string,
  startAt: Date,
  endAt: Date,
): Promise<void> {
  await db.insert(schema.events).values({ userId, seriesId, title, startAt, endAt })
}

export interface TemplateGoalRows {
  readonly goals: readonly {
    readonly id: string
    readonly kind: string
    readonly targetDate: string | null
    readonly templateKeys: readonly string[]
    readonly doneEventId: string | null
  }[]
  readonly measures: readonly { readonly id: string; readonly key: string | null }[]
  readonly targets: readonly { readonly kind: string; readonly dueOn: string | null }[]
  /** One-off events only: a habit's occurrences belong to its series. */
  readonly events: readonly {
    readonly id: string
    readonly title: string
    readonly startAt: Date | null
    readonly allDay: boolean
  }[]
  readonly series: readonly {
    readonly id: string
    readonly title: string
    readonly tracked: boolean
    readonly weeklyTarget: number | null
  }[]
  readonly links: readonly {
    readonly goalId: string
    readonly seriesId: string
    readonly promptMeasureId: string | null
  }[]
}

/** Everything a template goal writes for one user: the goal, its event, its habits and links. */
export async function templateGoalRows(userId: string): Promise<TemplateGoalRows> {
  const [goals, measures, targets, events, series, links] = await Promise.all([
    db
      .select({
        id: schema.goals.id,
        kind: schema.goals.kind,
        targetDate: schema.goals.targetDate,
        templateKeys: schema.goals.templateKeys,
        doneEventId: schema.goals.doneEventId,
      })
      .from(schema.goals)
      .where(eq(schema.goals.userId, userId)),
    db
      .select({ id: schema.measures.id, key: schema.measures.key })
      .from(schema.measures)
      .where(eq(schema.measures.userId, userId)),
    db
      .select({ kind: schema.goalTargets.kind, dueOn: schema.goalTargets.dueOn })
      .from(schema.goalTargets)
      .where(eq(schema.goalTargets.userId, userId))
      .orderBy(asc(schema.goalTargets.position)),
    db
      .select({
        id: schema.events.id,
        title: schema.events.title,
        startAt: schema.events.startAt,
        allDay: schema.events.allDay,
      })
      .from(schema.events)
      .where(and(eq(schema.events.userId, userId), sql`${schema.events.seriesId} IS NULL`)),
    db
      .select({
        id: schema.eventSeries.id,
        title: schema.eventSeries.title,
        tracked: schema.eventSeries.tracked,
        weeklyTarget: schema.eventSeries.weeklyTarget,
      })
      .from(schema.eventSeries)
      .where(eq(schema.eventSeries.userId, userId)),
    db
      .select({
        goalId: schema.goalSeriesLinks.goalId,
        seriesId: schema.goalSeriesLinks.seriesId,
        promptMeasureId: schema.goalSeriesLinks.promptMeasureId,
      })
      .from(schema.goalSeriesLinks)
      .where(eq(schema.goalSeriesLinks.userId, userId)),
  ])
  return { goals, measures, targets, events, series, links }
}

/** Makes new events and series of a user's visible to friends unless a write says otherwise. */
export async function shareByDefault(userId: string): Promise<void> {
  await db
    .insert(schema.calendarPrefs)
    .values({ userId, defaultVisibility: 'friends' })
    .onConflictDoUpdate({
      target: schema.calendarPrefs.userId,
      set: { defaultVisibility: 'friends' },
    })
}

/** Each of a user's series with who may see it, by title. */
export async function seriesVisibilities(userId: string) {
  return db
    .select({ title: schema.eventSeries.title, visibility: schema.eventSeries.visibility })
    .from(schema.eventSeries)
    .where(eq(schema.eventSeries.userId, userId))
    .orderBy(asc(schema.eventSeries.title))
}

export interface MilestoneGoalSeed {
  readonly title: string
  readonly measureName: string
  /** `YYYY-MM-DD`, after today. */
  readonly targetDate: string
  /** The checkpoint's due date, before the target date. */
  readonly checkpointDueOn: string
}

/** The seeded milestone's two targets, in km: the race itself and a checkpoint run before it. */
export const MILESTONE_GOAL = {
  raceLabel: 'Race distance',
  raceKm: 21,
  checkpointLabel: 'Long run checkpoint',
  checkpointKm: 16,
} as const
const MILESTONE_GOAL_START_DAYS_AGO = 14

/**
 * A milestone goal through the app's own create batch, for the edit page: a
 * reach target and a dated checkpoint on one distance measure.
 */
export async function seedMilestoneGoal(
  userId: string,
  seed: MilestoneGoalSeed,
): Promise<SeededRunningGoal> {
  const goalId = randomUUID()
  const measureId = randomUUID()
  const target = {
    measureId,
    window: 'entry',
    aggregation: 'max',
    comparator: 'gte',
    valueHi: null,
    baseline: null,
    startsOn: null,
  } as const
  await writeNewGoal(db, {
    userId,
    goalId,
    title: seed.title,
    kind: 'milestone',
    targetDate: seed.targetDate,
    startedOn: daysAgo(MILESTONE_GOAL_START_DAYS_AGO),
    measures: [{ id: measureId, name: seed.measureName, dimension: 'distance', freeUnit: null }],
    targets: [
      {
        ...target,
        label: MILESTONE_GOAL.raceLabel,
        kind: 'reach',
        value: MILESTONE_GOAL.raceKm,
        dueOn: null,
      },
      {
        ...target,
        label: MILESTONE_GOAL.checkpointLabel,
        kind: 'checkpoint',
        value: MILESTONE_GOAL.checkpointKm,
        dueOn: seed.checkpointDueOn,
      },
    ],
    now: new Date(),
  })
  return { goalId, measureId }
}

export interface StoredGoalEdit {
  readonly title: string
  readonly targetDate: string | null
  readonly targets: readonly {
    readonly id: string
    readonly label: string
    readonly value: number
    readonly dueOn: string | null
  }[]
}

/** What an edit can change on a goal, as stored: its title, date and targets in display order. */
export async function storedGoalEdit(goalId: string): Promise<StoredGoalEdit | undefined> {
  const [[goal], targets] = await Promise.all([
    db
      .select({ title: schema.goals.title, targetDate: schema.goals.targetDate })
      .from(schema.goals)
      .where(eq(schema.goals.id, goalId)),
    db
      .select({
        id: schema.goalTargets.id,
        label: schema.goalTargets.label,
        value: schema.goalTargets.value,
        dueOn: schema.goalTargets.dueOn,
      })
      .from(schema.goalTargets)
      .where(eq(schema.goalTargets.goalId, goalId))
      .orderBy(asc(schema.goalTargets.position)),
  ])
  return goal === undefined ? undefined : { ...goal, targets }
}

// MCP OAuth (cybond-specs#37): each test of mcp-oauth.spec.ts runs as its own
// user, so connections, grants and activity never leak between tests.

/** A plan as stored on `users.plan`: null is a lapsed (or never paid) plan. */
export type OAuthUserPlan = (typeof schema.users.$inferSelect)['plan']

export interface OAuthUser {
  readonly id: string
  /** One event today at noon UTC, which `get_schedule` must return. */
  readonly eventTitle: string
}

/**
 * A fresh user with the given plan, first run and sharing setup answered (so
 * no dialog covers a page) and one event today. Delete with `deleteUser`;
 * their sessions, grants and activity cascade.
 */
export async function seedOAuthUser(plan: OAuthUserPlan): Promise<OAuthUser> {
  // A bare uuid, as Auth.js mints: the MCP actor refuses any other user id.
  const id = randomUUID()
  const eventTitle = `E2E oauth event ${id.slice(-8)}`
  await db.insert(schema.users).values({
    id,
    email: `e2e-oauth-${id}@example.test`,
    name: 'E2E OAuth',
    username: `oauth_${id.slice(-8).replace(/-/g, '0')}`,
    plan,
    firstRunDoneAt: new Date(),
  })
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: new Date() })
  const noon = seededNoon()
  await db.insert(schema.events).values({
    userId: id,
    title: eventTitle,
    startAt: noon,
    endAt: new Date(noon.getTime() + HALF_HOUR_MS),
  })
  return { id, eventTitle }
}

export interface SeededConnection {
  readonly clientId: string
  readonly clientName: string
}

const SEEDED_CONNECTION_REDIRECT = 'http://127.0.0.1:4665/callback'

/**
 * One live connection for `userId`, as the consent upsert leaves it, with two
 * rows of recent activity: a DCR client, its grant and audit rows. Delete
 * with `deleteOAuthClient`.
 */
export async function seedConnectedApp(userId: string): Promise<SeededConnection> {
  const clientId = `dcr_e2e_${randomUUID()}`
  const clientName = `E2E Seeded App ${clientId.slice(-6)}`
  await db.insert(schema.oauthClients).values({
    id: clientId,
    kind: 'dcr',
    clientName,
    redirectUris: [SEEDED_CONNECTION_REDIRECT],
  })
  const [grant] = await db
    .insert(schema.oauthGrants)
    .values({
      userId,
      clientId,
      clientNameSnapshot: clientName,
      redirectHost: new URL(SEEDED_CONNECTION_REDIRECT).host,
      scopes: ['cybond.read', 'cybond.write'],
      lastUsedAt: new Date(),
    })
    .returning({ id: schema.oauthGrants.id })
  await db.insert(schema.mcpAuditLog).values([
    {
      userId,
      grantId: grant!.id,
      clientName,
      tool: 'create_event',
      action: 'create',
      outcome: 'ok',
      targetId: randomUUID(),
    },
    {
      userId,
      grantId: grant!.id,
      clientName,
      tool: 'delete_event',
      action: 'delete',
      outcome: 'refused',
    },
  ])
  return { clientId, clientName }
}

/** A site on the person's blocking list, open during events with one of these titles. */
export async function seedBlockedSite(
  userId: string,
  domain: string,
  unblockTitles: readonly string[] = [],
): Promise<void> {
  await db.insert(schema.siteBlockRules).values({ userId, domain, unblockTitles })
}

/** Ends every app connection of the person, as Disconnect does for one. */
export async function endConnectionsOf(userId: string): Promise<void> {
  await db.delete(schema.oauthGrants).where(eq(schema.oauthGrants.userId, userId))
}

export async function setAccountPlan(userId: string, plan: OAuthUserPlan): Promise<void> {
  await db.update(schema.users).set({ plan }).where(eq(schema.users.id, userId))
}

/** Deletes an OAuth client; its grants, codes and tokens cascade. */
export async function deleteOAuthClient(clientId: string): Promise<void> {
  await db.delete(schema.oauthClients).where(eq(schema.oauthClients.id, clientId))
}

/**
 * A token as the dev server stores it (`src/lib/token-crypto.ts`'s `v1:` AES-GCM
 * format) under its TOKEN_ENC_KEY. Done here because that module reads the
 * app's validated env, which this process does not have.
 */
function encryptForDevServer(plain: string): string {
  const iv = randomBytes(GCM_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(DEV_TOKEN_ENC_KEY, 'base64'), iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${data.toString('base64')}`
}

const GCM_IV_BYTES = 12
const GOOGLE_TOKEN_TTL_SECONDS = 24 * 60 * 60

/**
 * A fresh user (finished first run, answered sharing step) whose Google
 * account row holds encrypted placeholder tokens, an expiry and the
 * import connect's scopes (insert plus both read scopes), so Settings shows the
 * import picker and every Google call goes to the fake Google. Delete it with
 * `deleteUser` (accounts and every import row cascade). The grant is in the
 * `accounts` row alone, as every calendar that a sign-in connected is. With
 * `expired`, the first call to Google has to refresh the access token.
 */
export async function seedGoogleImportUser({
  scope = CALENDAR_IMPORT_CONNECT_SCOPE,
  refreshToken = 'e2e-fake-refresh-token',
  expired = false,
}: {
  readonly scope?: string
  readonly refreshToken?: string | null
  readonly expired?: boolean
} = {}): Promise<string> {
  const id = `e2e-gimport-${randomUUID()}`
  const now = new Date()
  await db.insert(schema.users).values({
    id,
    email: `${id}@example.test`,
    name: 'E2E Import',
    username: `gi_${id.slice(-8).replace(/-/g, '0')}`,
    firstRunDoneAt: now,
  })
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: now })
  await db.insert(schema.accounts).values({
    userId: id,
    type: 'oauth',
    provider: 'google',
    providerAccountId: googleAccountOf(id),
    access_token: encryptForDevServer('e2e-fake-access-token'),
    refresh_token: refreshToken === null ? null : encryptForDevServer(refreshToken),
    expires_at: Math.floor(now.getTime() / 1000) + (expired ? -1 : 1) * GOOGLE_TOKEN_TTL_SECONDS,
    token_type: 'Bearer',
    scope,
  })
  return id
}

/** The Google account id a seeded import user signs in with. */
export const googleAccountOf = (userId: string): string => `google-${userId}`

/** `userId`'s Google connection as stored, or null. */
export async function googleConnectionOf(
  userId: string,
): Promise<{ readonly providerAccountId: string; readonly status: string } | null> {
  const [row] = await db
    .select({
      providerAccountId: schema.connections.providerAccountId,
      status: schema.connections.status,
    })
    .from(schema.connections)
    .where(and(eq(schema.connections.userId, userId), eq(schema.connections.provider, 'google')))
  return row ?? null
}

/** The Google accounts `userId` signs in with. */
export async function googleSignInsOf(userId: string): Promise<readonly string[]> {
  const rows = await db
    .select({ providerAccountId: schema.accounts.providerAccountId })
    .from(schema.accounts)
    .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.provider, 'google')))
  return rows.map(({ providerAccountId }) => providerAccountId)
}

/** Whether `userId`'s Google sign-in still holds a calendar's refresh token. */
export async function signInHoldsCalendar(userId: string): Promise<boolean> {
  const rows = await db
    .select({ refreshToken: schema.accounts.refresh_token })
    .from(schema.accounts)
    .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.provider, 'google')))
  return rows.some(({ refreshToken }) => refreshToken !== null)
}

interface DeletableUserSeed {
  readonly plan: OAuthUserPlan
  readonly stripeCustomerId?: string
  /** Adds the credits `grantCredits` gives. */
  readonly credits?: boolean
  /** Links Google Calendar with this refresh token. */
  readonly googleRefreshToken?: string
}

/**
 * A person of their own for a spec that deletes the account, past the first
 * run. `deleteUser` afterwards is harmless when the spec already deleted them.
 */
export async function seedDeletableUser({
  plan,
  stripeCustomerId,
  credits = false,
  googleRefreshToken,
}: DeletableUserSeed): Promise<{ readonly id: string; readonly username: string }> {
  const id = randomUUID()
  const username = `leaving_${id.slice(0, 8)}`
  const now = new Date()
  await db.insert(schema.users).values({
    id,
    email: `e2e-leaving-${id}@example.test`,
    name: 'E2E Leaving',
    username,
    plan,
    stripeCustomerId,
    firstRunDoneAt: now,
  })
  await db.insert(schema.calendarPrefs).values({ userId: id, sharingSetupAt: now })
  if (credits) await grantCredits(id)
  if (googleRefreshToken !== undefined) {
    await db.insert(schema.accounts).values({
      userId: id,
      type: 'oauth',
      provider: 'google',
      providerAccountId: `google-${id}`,
      access_token: encryptForDevServer('e2e-fake-access-token'),
      refresh_token: encryptForDevServer(googleRefreshToken),
      expires_at: Math.floor(now.getTime() / 1000) + GOOGLE_TOKEN_TTL_SECONDS,
      token_type: 'Bearer',
      scope: CALENDAR_IMPORT_CONNECT_SCOPE,
    })
  }
  return { id, username }
}

/** Whether the account is still there. */
export async function userExists(userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
  return rows.length > 0
}

/** Changes a username behind an open page, as a rename in another tab would. */
export async function renameUser(userId: string, username: string): Promise<void> {
  await db.update(schema.users).set({ username }).where(eq(schema.users.id, userId))
}

/** When one of `userId`'s import calendars last synced, or null when it never has. */
export async function importCalendarSyncedAt(
  userId: string,
  calendarId: string,
): Promise<Date | null> {
  const [row] = await db
    .select({ lastSyncedAt: schema.googleImportCalendars.lastSyncedAt })
    .from(schema.googleImportCalendars)
    .where(
      and(
        eq(schema.googleImportCalendars.userId, userId),
        eq(schema.googleImportCalendars.calendarId, calendarId),
      ),
    )
  return row?.lastSyncedAt ?? null
}

/** Deletes one of `userId`'s events, as deleting it in Cybond would. */
export async function deleteEventOf(userId: string, eventId: string): Promise<void> {
  await db
    .delete(schema.events)
    .where(and(eq(schema.events.userId, userId), eq(schema.events.id, eventId)))
}

/** Gives one of `userId`'s events this plan as its only detail, as a hand edit elsewhere would. */
export async function setPlanOf(userId: string, eventId: string, plan: SessionPlan): Promise<void> {
  await db
    .update(schema.events)
    .set({ details: [{ id: 'plan', kind: 'exercise', plan, shared: false, ownPlan: true }] })
    .where(and(eq(schema.events.userId, userId), eq(schema.events.id, eventId)))
}

/** Marks one of `userId`'s events fixed. */
export async function fixEventOf(userId: string, eventId: string): Promise<void> {
  await db
    .update(schema.events)
    .set({ fixed: true })
    .where(and(eq(schema.events.userId, userId), eq(schema.events.id, eventId)))
}

export interface EventPlaceAndTime {
  readonly location: string | null
  readonly startAt: Date | null
  readonly endAt: Date | null
}

/** Sets the place and time of one of `userId`'s events, as an edit elsewhere would. */
export async function changePlaceAndTimeOf(
  userId: string,
  eventId: string,
  change: EventPlaceAndTime,
): Promise<void> {
  await db
    .update(schema.events)
    .set(change)
    .where(and(eq(schema.events.userId, userId), eq(schema.events.id, eventId)))
}

/** One event's title, place and time as stored. */
export async function readTitlePlaceAndTime(
  eventId: string,
): Promise<(EventPlaceAndTime & { readonly title: string }) | undefined> {
  const [row] = await db
    .select({
      title: schema.events.title,
      location: schema.events.location,
      startAt: schema.events.startAt,
      endAt: schema.events.endAt,
    })
    .from(schema.events)
    .where(eq(schema.events.id, eventId))
  return row
}

/** One event's level and its two switches. */
export async function readEventSharing(eventId: string): Promise<EventSharing | undefined> {
  const [row] = await db
    .select({
      title: schema.events.title,
      visibility: schema.events.visibility,
      locationVisible: schema.events.locationVisible,
      descriptionVisible: schema.events.descriptionVisible,
    })
    .from(schema.events)
    .where(eq(schema.events.id, eventId))
  return row
}

export interface EventSharing {
  readonly title: string
  readonly visibility: string
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
}

/**
 * Puts events at noon UTC today, for an hour, and returns the day. A walk's session is
 * seeded relative to now, and the calendar folds away what falls in the asleep hours.
 */
export async function moveToNoon(...eventIds: readonly string[]): Promise<string> {
  const day = new Date().toISOString().slice(0, 'YYYY-MM-DD'.length)
  await db
    .update(schema.events)
    .set({ startAt: new Date(`${day}T12:00:00Z`), endAt: new Date(`${day}T13:00:00Z`) })
    .where(inArray(schema.events.id, [...eventIds]))
  return day
}

/** The titles of the two events `seedReminderUser` makes due, earliest first. */
export const REMINDER_EVENT_TITLE = 'Lunchtime strength'
export const REMINDER_SECOND_TITLE = 'Evening mobility'

/**
 * A fresh user with Reminders on and two events whose 10-minute reminders are
 * already due: one starts in 5 minutes (its id is returned), one in 8 (cybond-specs#5, phase A).
 * Its own user, so no other spec's pages ever show the reminder. Delete it
 * with `deleteUser`.
 */
export async function seedReminderUser(): Promise<{
  readonly id: string
  readonly eventId: string
}> {
  const { id } = await seedNewUser()
  await db.update(schema.users).set({ firstRunDoneAt: new Date() }).where(eq(schema.users.id, id))
  await db
    .insert(schema.calendarPrefs)
    .values({ userId: id, sharingSetupAt: new Date(), remindersEnabled: true })
  const startAt = new Date(Date.now() + 5 * MINUTE_MS)
  const secondStartAt = new Date(Date.now() + 8 * MINUTE_MS)
  const [event] = await db
    .insert(schema.events)
    .values([
      {
        userId: id,
        title: REMINDER_EVENT_TITLE,
        startAt,
        endAt: new Date(startAt.getTime() + 45 * MINUTE_MS),
        remindMinutesBefore: 10,
      },
      {
        userId: id,
        title: REMINDER_SECOND_TITLE,
        startAt: secondStartAt,
        endAt: new Date(secondStartAt.getTime() + 30 * MINUTE_MS),
        remindMinutesBefore: 10,
      },
    ])
    .returning({ id: schema.events.id })
  if (!event) throw new Error('seedReminderUser: the events were not inserted')
  return { id, eventId: event.id }
}

/**
 * `seedReminderUser` with a plan on the sooner event, one device for the push
 * and credits for the chat: everything a walk-through from a due reminder needs
 * (cybond-specs#5). The later event is dropped, so one push is due. Delete it
 * with `deleteUser`.
 */
export async function seedWalkUser(
  subscription: Readonly<{ endpoint: string; p256dh: string; auth: string }>,
  plan: SessionPlan,
): Promise<{ readonly id: string; readonly eventId: string }> {
  const user = await seedReminderUser()
  await db.batch([
    db
      .delete(schema.events)
      .where(and(eq(schema.events.userId, user.id), ne(schema.events.id, user.eventId))),
    db
      .update(schema.events)
      .set({ details: [{ id: 'plan', kind: 'exercise', plan, shared: false }] })
      .where(eq(schema.events.id, user.eventId)),
    db.insert(schema.pushSubscriptions).values({ userId: user.id, ...subscription }),
  ])
  await grantCredits(user.id)
  return user
}

/** What `checkInElsewhere` stores: the first exercise done, as another tab would save it. */
export const ELSEWHERE_RESULTS = [{ itemId: 'squat', status: 'done' }] as const

/** A check-in saved on another tab while a walk-through's card was open. */
export async function checkInElsewhere(user: {
  readonly id: string
  readonly eventId: string
}): Promise<void> {
  await db.insert(schema.checkIns).values({
    userId: user.id,
    eventId: user.eventId,
    routeId: 'main',
    occurredAt: new Date(),
    results: [...ELSEWHERE_RESULTS],
  })
}

/** The one event `seedOvernightUser` makes, the UTC day it starts on and its start. */
export const OVERNIGHT_EVENT_TITLE = 'Night shift'
export const OVERNIGHT_EVENT_DAY = '2026-03-11'
export const OVERNIGHT_EVENT_START = `${OVERNIGHT_EVENT_DAY}T23:20:00Z`
const OVERNIGHT_EVENT_MINUTES = 70

/**
 * A fresh user with one event that crosses midnight (UTC): 23:20 on
 * `OVERNIGHT_EVENT_DAY` to 00:30 the next day, so the calendar draws it as two
 * chips, the second its after-midnight part (#671). Fixed dates, so the chips
 * are the same at any hour. Delete it with `deleteUser`.
 */
export async function seedOvernightUser(): Promise<{ readonly id: string }> {
  const { id } = await seedNewUser()
  await db.update(schema.users).set({ firstRunDoneAt: new Date() }).where(eq(schema.users.id, id))
  // Awake all day, so both parts sit inside the held window: since #761 an event
  // wholly in the sleeping hours shows only with "Show sleeping hours" on.
  await db.insert(schema.calendarPrefs).values({
    userId: id,
    sharingSetupAt: new Date(),
    workingHoursStart: 0,
    workingHoursEnd: LAST_MINUTE_OF_DAY,
  })
  await db.insert(schema.events).values({
    userId: id,
    title: OVERNIGHT_EVENT_TITLE,
    startAt: new Date(OVERNIGHT_EVENT_START),
    endAt: new Date(
      new Date(OVERNIGHT_EVENT_START).getTime() + OVERNIGHT_EVENT_MINUTES * MINUTE_MS,
    ),
  })
  return { id }
}

const MOVED_FROM_HOUR = 10
const MOVED_TO_HOUR = 16
const SESSION_MINUTES = 60
const A_DAY_MS = 86_400_000

/**
 * A daily series linked to an imported one, whose only session, tomorrow (UTC),
 * was moved by the person and still has the import's private level.
 */
export async function seedMovedImportedSession(userId: string, title: string): Promise<void> {
  const day = new Date(Date.now() + A_DAY_MS)
  const at = (hour: number, minute = 0): Date => {
    const instant = new Date(day)
    instant.setUTCHours(hour, minute, 0, 0)
    return instant
  }
  const [series] = await db
    .insert(schema.eventSeries)
    .values({
      userId,
      title,
      freq: 'daily',
      startMinutes: MOVED_FROM_HOUR * 60,
      durationMin: SESSION_MINUTES,
      timeZone: 'UTC',
      startsAt: at(0),
      until: at(23, 59),
      generatedThrough: at(23, 59),
    })
    .returning({ id: schema.eventSeries.id })
  if (series === undefined) throw new Error(`Could not seed the series ${title}`)
  const calendarId = 'e2e-imported-calendar'
  await db
    .insert(schema.googleImportCalendars)
    .values({ userId, calendarId, summary: 'Imported', accessRole: 'owner' })
  await db.insert(schema.googleEventLinks).values({
    userId,
    calendarId,
    googleEventId: `e2e-series-${series.id}`,
    seriesId: series.id,
    kind: 'series',
    etag: '"1"',
  })
  await db.insert(schema.events).values({
    userId,
    title,
    seriesId: series.id,
    startAt: at(MOVED_TO_HOUR),
    endAt: at(MOVED_TO_HOUR + 1),
    movedFromAt: at(MOVED_FROM_HOUR),
  })
}

/** The levels a user has chosen for single sessions, one per stored choice. */
export async function sessionLevelsChosenBy(userId: string): Promise<(string | null)[]> {
  const rows = await db
    .select({ visibility: schema.sessionSharingChoices.visibility })
    .from(schema.sessionSharingChoices)
    .where(eq(schema.sessionSharingChoices.userId, userId))
  return rows.map((row) => row.visibility)
}

/** A series whose Events row holds one of the longest patterns the product can make. */
export interface RowPattern {
  readonly title: string
  readonly rule: Pick<
    typeof schema.eventSeries.$inferInsert,
    'freq' | 'weekdays' | 'dayOfMonth' | 'nthOrdinal' | 'nthWeekday' | 'month' | 'slots'
  >
  readonly startMinutes: number
  readonly durationMin: number
  readonly timeZone?: string
  readonly dayVariants?: readonly DayVariant[]
  readonly until?: Date
}

/**
 * Adds each pattern as a series of `userId`, with one session tomorrow unless its
 * end date has passed (such a series has nothing next, so it is listed in Past).
 */
export async function seedRowPatterns(
  userId: string,
  patterns: readonly RowPattern[],
): Promise<void> {
  const now = Date.now()
  const tomorrow = seededNoon().getTime() + DAY_MS
  const generatedThrough = new Date(
    tomorrow + WEEKS_PAST_GENERATION_WINDOW * DAYS_PER_WEEK * DAY_MS,
  )
  for (const { rule, title, startMinutes, durationMin, timeZone, dayVariants, until } of patterns) {
    const seriesId = randomUUID()
    await db.insert(schema.eventSeries).values({
      ...rule,
      id: seriesId,
      userId,
      title,
      startMinutes,
      durationMin,
      timeZone: timeZone ?? 'UTC',
      dayVariants: dayVariants ?? [],
      until,
      generatedThrough,
    })
    const ended = until !== undefined && until.getTime() < now
    const startAt = new Date(ended ? until.getTime() - DAY_MS : tomorrow)
    await db.insert(schema.events).values({
      userId,
      seriesId,
      title,
      startAt,
      endAt: new Date(startAt.getTime() + MS_PER_HOUR),
      status: ended ? 'completed' : 'pending',
    })
  }
}

/** The rule days and tracking of the user's series with this title. */
export async function seriesDaysAndTracking(
  userId: string,
  title: string,
): Promise<readonly { readonly weekdays: readonly number[] | null; readonly tracked: boolean }[]> {
  return db
    .select({ weekdays: schema.eventSeries.weekdays, tracked: schema.eventSeries.tracked })
    .from(schema.eventSeries)
    .where(and(eq(schema.eventSeries.userId, userId), eq(schema.eventSeries.title, title)))
}
