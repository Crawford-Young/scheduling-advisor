import { sql } from 'drizzle-orm'
import {
  pgTable,
  text,
  timestamp,
  integer,
  uuid,
  primaryKey,
  json,
  jsonb,
  index,
  uniqueIndex,
  boolean,
  check,
  date,
  smallint,
  unique,
} from 'drizzle-orm/pg-core'
import type { CalendarDayOverrides } from '@/lib/schemas/calendar-prefs'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { CheckInResults } from '@/lib/schemas/session-plan'

// ── Auth.js v5 required tables ────────────────────────────────────────────────

export const users = pgTable('users', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text('name'),
  email: text('email').notNull().unique(),
  emailVerified: timestamp('email_verified', { mode: 'date' }),
  image: text('image'),
  timezone: text('timezone').notNull().default('UTC'),
  username: text('username').unique(),
  bio: text('bio'),
  plan: text('plan', { enum: ['starter', 'growth', 'pro', 'comped'] }),
  stripeCustomerId: text('stripe_customer_id').unique(),
  tokenResetAt: timestamp('token_reset_at'),
  // Stamped on every setUsername write EXCEPT the first-ever set (one-change
  // grace, user decision 2026-07-28). The first name a user picks can be
  // corrected once for free; that correction stamps the column and starts the
  // 14-day clock. NULL on rows that predate the username-boundaries wave —
  // those users get exactly one un-gated rename on the same terms.
  lastUsernameChangeAt: timestamp('last_username_change_at', { withTimezone: true, mode: 'date' }),
  // When the first run (cybond-specs#16) was finished or skipped; null = not
  // yet. It shows only while this is null AND the user has no events.
  firstRunDoneAt: timestamp('first_run_done_at', { withTimezone: true, mode: 'date' }),
  // Optional, private (cybond-specs#34): sizes the owner's life-in-weeks view
  // only. Never in a friend/profile shape and never sent to Cy.
  birthYear: smallint('birth_year'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

export const accounts = pgTable(
  'accounts',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    provider: text('provider').notNull(),
    providerAccountId: text('provider_account_id').notNull(),
    refresh_token: text('refresh_token'),
    access_token: text('access_token'),
    expires_at: integer('expires_at'),
    token_type: text('token_type'),
    scope: text('scope'),
    id_token: text('id_token'),
    session_state: text('session_state'),
  },
  (account) => [primaryKey({ columns: [account.provider, account.providerAccountId] })],
)

export const sessions = pgTable('sessions', {
  sessionToken: text('session_token').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expires: timestamp('expires', { mode: 'date' }).notNull(),
})

export const verificationTokens = pgTable(
  'verification_tokens',
  {
    identifier: text('identifier').notNull(),
    token: text('token').notNull(),
    expires: timestamp('expires', { mode: 'date' }).notNull(),
  },
  (vt) => [primaryKey({ columns: [vt.identifier, vt.token] })],
)

// ── App tables ─────────────────────────────────────────────────────────────────

export const pushSubscriptions = pgTable('push_subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

export const calendarPrefs = pgTable('calendar_prefs', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' })
    .unique(),
  // Minutes-since-midnight: 540 = 09:00, 1020 = 17:00. NOT the app default
  // (07:00/23:00, DEFAULT_WAKE/SLEEP_MINUTES in src/lib/calendar-windows.ts):
  // inserts that create a row pass those explicitly (cybond-specs#15).
  workingHoursStart: integer('working_hours_start').notNull().default(540),
  workingHoursEnd: integer('working_hours_end').notNull().default(1020),
  maxDailyTaskMinutes: integer('max_daily_task_minutes').notNull().default(120),
  dayOverrides: jsonb('day_overrides').$type<CalendarDayOverrides>(),
  use24h: boolean('use_24h').notNull().default(false),
  // TTL auto-delete window in days; null = disabled.
  ttlDays: integer('ttl_days'),
  defaultVisibility: text('default_visibility', {
    enum: ['public', 'friends', 'busy', 'private'],
  })
    .notNull()
    .default('private'),
  // Per-detail visibility (cybond-specs#8): seeds the location, description
  // and each new block's Shared toggle in create flows. Hidden by default.
  shareDetailsByDefault: boolean('share_details_by_default').notNull().default(false),
  // When the one-time sharing setup step was answered; null = never asked.
  sharingSetupAt: timestamp('sharing_setup_at', { withTimezone: true, mode: 'date' }),
  // Reminders master switch (cybond-specs#5): off until the person turns it on
  // in Settings, which also subscribes this device to push.
  remindersEnabled: boolean('reminders_enabled').notNull().default(false),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type', { enum: ['check_in', 'general'] })
      .notNull()
      .default('general'),
    model: text('model', { enum: ['sonnet', 'opus'] })
      .notNull()
      .default('sonnet'),
    title: text('title'),
    deletedAt: timestamp('deleted_at', { mode: 'date' }),
    expiresAt: timestamp('expires_at', { mode: 'date' })
      .notNull()
      .default(sql`now() + interval '30 days'`),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('conversations_user_id_idx').on(t.userId),
    index('conversations_expires_at_idx').on(t.expiresAt),
    index('conversations_deleted_at_idx').on(t.deletedAt),
  ],
)

export const messages = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),
  content: json('content').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
})

export const tokenLedger = pgTable(
  'token_ledger',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // A plain text column: 'promotion' (cybond-specs#21) needed no SQL change.
    type: text('type', { enum: ['monthly_grant', 'purchase', 'usage', 'promotion'] }).notNull(),
    amount: integer('amount').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [index('token_ledger_user_id_idx').on(t.userId)],
)

// ── Promotions (cybond-specs#21) ─────────────────────────────────────────────
// A dated token deal. `signup` deals have no code and are granted on a new
// account's first sign-in; `code` deals are redeemed on the Tokens page. Rows
// are managed by `scripts/db/promotions.mjs`, never seeded. Rules:
// docs/agents/promotions.md.

export const promotions = pgTable(
  'promotions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Null for a signup deal; matched trimmed and case-insensitively.
    code: text('code'),
    // Shown to people as "<label>: N free tokens".
    label: text('label').notNull(),
    tokens: integer('tokens').notNull(),
    kind: text('kind', { enum: ['signup', 'code'] }).notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'date' }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true, mode: 'date' }).notNull(),
    // Total grants allowed across all users; null = no cap.
    maxGrants: integer('max_grants'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('promotions_code_lower_idx').on(sql`lower(${t.code})`),
    check('promotions_tokens_positive', sql`${t.tokens} > 0`),
    check('promotions_max_grants_positive', sql`${t.maxGrants} IS NULL OR ${t.maxGrants} > 0`),
    check('promotions_window_ordered', sql`${t.endsAt} > ${t.startsAt}`),
    check('promotions_code_matches_kind', sql`(${t.kind} = 'code') = (${t.code} IS NOT NULL)`),
  ],
)

export const promotionGrants = pgTable(
  'promotion_grants',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    promotionId: uuid('promotion_id')
      .notNull()
      .references(() => promotions.id),
    grantedAt: timestamp('granted_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    // The id the grant's token_ledger credit is written with. Chosen before the
    // credit exists (neon-http has no transactions), so a grant whose ledger row
    // is missing is detectable and its retry can never credit twice.
    ledgerEntryId: uuid('ledger_entry_id').notNull().unique(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.promotionId] }),
    index('promotion_grants_promotion_id_idx').on(t.promotionId),
  ],
)

// ── Event series (Wave 4) ────────────────────────────────────────────────────
// A recurrence RULE plus fill fields and a `generatedThrough` high-water mark.
// The sliding-window sweep materialises independent `events` rows from it — no
// field sync, no tombstones; a deleted occurrence never resurrects. See
// docs/scheduling-advisor/specs/2026-07-21-event-series-recurrence-design.md.
// A habit is a series with `tracked = true` (never a standalone event); the old
// `activities` template table was dropped in migration 0028 (habits slice 2).

export const eventSeries = pgTable('event_series', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  description: text('description'),
  location: text('location'),
  color: text('color'),
  visibility: text('visibility', { enum: ['public', 'friends', 'busy', 'private'] })
    .notNull()
    .default('private'),
  // Per-detail visibility (cybond-specs#8) — FILL fields like visibility.
  locationVisible: boolean('location_visible').notNull().default(false),
  descriptionVisible: boolean('description_visible').notNull().default(false),
  // Tracking (habits slice 1) — FILL fields like visibility: stamped onto each
  // generated occurrence, never retro-edited onto existing rows.
  tracked: boolean('tracked').notNull().default(false),
  weeklyTarget: integer('weekly_target'),
  // Typed detail blocks (detail-blocks.ts). On a series, a fill field like the
  // others: stamped onto each generated occurrence, never retro-edited.
  details: jsonb('details').$type<readonly DetailBlock[]>().notNull().default([]),
  // Fixed (cybond-specs#9) — a FILL field: stamped onto each generated
  // occurrence, never retro-edited, not generation-affecting.
  fixed: boolean('fixed').notNull().default(false),
  // Reminder lead time in minutes (cybond-specs#5; 0 = at start, null = none).
  // A FILL field like `tracked`: stamped onto each generated occurrence.
  remindMinutesBefore: integer('remind_minutes_before'),
  freq: text('freq', { enum: ['daily', 'weekly', 'monthly', 'yearly'] }).notNull(),
  // Weekly: selected weekdays 0–6 Sun-first.
  weekdays: jsonb('weekdays').$type<readonly number[]>(),
  // Monthly day-of-month mode (1–31, clamped to short months); yearly day-within-month.
  dayOfMonth: integer('day_of_month'),
  // Monthly nth-weekday mode: 1–4, -1 = last.
  nthOrdinal: integer('nth_ordinal'),
  nthWeekday: integer('nth_weekday'),
  // Yearly: 1–12.
  month: integer('month'),
  startMinutes: integer('start_minutes').notNull(),
  durationMin: integer('duration_min').notNull(),
  timeZone: text('time_zone'),
  until: timestamp('until', { withTimezone: true, mode: 'date' }),
  // The anchored first start (createDaySeries, or createSeries given an anchor);
  // a rule edit never regenerates before its local day (#202). Null = no anchor:
  // a rule edit regenerates from now.
  startsAt: timestamp('starts_at', { withTimezone: true, mode: 'date' }),
  generatedThrough: timestamp('generated_through', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const events = pgTable('events', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  // Parent recurrence rule that materialised this occurrence; null = one-off.
  // SET NULL on series delete-keep unlinks occurrences without removing them.
  seriesId: uuid('series_id').references(() => eventSeries.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  description: text('description'),
  location: text('location'),
  startAt: timestamp('start_at', { withTimezone: true, mode: 'date' }),
  endAt: timestamp('end_at', { withTimezone: true, mode: 'date' }),
  allDay: boolean('all_day').notNull().default(false),
  status: text('status', { enum: ['pending', 'completed'] })
    .notNull()
    .default('pending'),
  // Fixed (cybond-specs#9): can't be moved or resized; updateEvent refuses a
  // time change unless the same call sets fixed:false. Replaces the UI-only
  // `locked` column, dropped (with `plan`) by migration 0032.
  fixed: boolean('fixed').notNull().default(false),
  color: text('color'),
  visibility: text('visibility', { enum: ['public', 'friends', 'busy', 'private'] })
    .notNull()
    .default('private'),
  // Per-detail visibility (cybond-specs#8): shown to a viewer who sees the
  // full event only when on. Hidden by default.
  locationVisible: boolean('location_visible').notNull().default(false),
  descriptionVisible: boolean('description_visible').notNull().default(false),
  // Tracking (habits slice 1): a tracked event is a habit occurrence.
  tracked: boolean('tracked').notNull().default(false),
  weeklyTarget: integer('weekly_target'),
  // Typed detail blocks (detail-blocks.ts); the exercise block holds the session plan.
  details: jsonb('details').$type<readonly DetailBlock[]>().notNull().default([]),
  // Reminder lead time in minutes (cybond-specs#5; 0 = at start, null = none).
  remindMinutesBefore: integer('remind_minutes_before'),
  // When this occurrence's reminder went out; null = not sent. updateEvent
  // clears it when the start or the lead time changes, so a moved event
  // reminds again.
  reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// ── Check-ins (habits slice 1) ───────────────────────────────────────────────
// One per event occurrence (unique eventId) — a later edit updates the row.
// A check-in OUTLIVES its event: TTL and manual deletes null `eventId` (and a
// series delete nulls `seriesId`, recorded at write time) instead of
// cascading, so the weekly check-in measure survives. Unique still holds —
// Postgres treats NULLs as distinct. `routeId` names the SessionPlan route
// taken; `results` holds per-item outcomes. The (userId, createdAt) index
// serves the per-person-per-week measure.
export const checkIns = pgTable(
  'check_ins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .references(() => events.id, { onDelete: 'set null' })
      .unique(),
    seriesId: uuid('series_id').references(() => eventSeries.id, { onDelete: 'set null' }),
    routeId: text('route_id'),
    // The session's own start time, copied from the event at write time. The
    // weekly check-in measure groups by this, not created_at, so it survives the
    // event being deleted and a late check-in counts toward the session's week.
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    results: jsonb('results').$type<CheckInResults>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [index('check_ins_user_id_occurred_at_idx').on(t.userId, t.occurredAt)],
)

// ── Day ratings (cybond-specs#34) ────────────────────────────────────────────
// One private 1-5 rating per person per LOCAL date (the viewer's `tz` cookie
// zone, read back as `YYYY-MM-DD` text). Owner-only: never in a friend or
// profile shape, never sent to Cy. Account deletion cascades.
export const dayRatings = pgTable(
  'day_ratings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    date: date('date', { mode: 'string' }).notNull(),
    rating: smallint('rating').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    unique('day_ratings_user_date_unique').on(t.userId, t.date),
    check('day_ratings_rating_range', sql`${t.rating} BETWEEN 1 AND 5`),
  ],
)

// ── Friends (friends-w1) ─────────────────────────────────────────────────────
// One row per pair: doubles as request queue (pending) and friend edge
// (accepted). Decline/cancel/unfriend DELETE the row — no tombstones, a pair
// can re-request later. The expression unique index makes the pair unique in
// either direction.
export const friendships = pgTable(
  'friendships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // users.id is `text` (Auth.js convention, see the users table above) —
    // requesterId/addresseeId must match that column type or the FK
    // constraint cannot be created (uuid and text are not comparable types).
    requesterId: text('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    addresseeId: text('addressee_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['pending', 'accepted'] })
      .notNull()
      .default('pending'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    respondedAt: timestamp('responded_at', { mode: 'date' }),
  },
  (t) => [
    uniqueIndex('friendships_pair_unique_idx').on(
      sql`least(${t.requesterId}, ${t.addresseeId})`,
      sql`greatest(${t.requesterId}, ${t.addresseeId})`,
    ),
    index('friendships_requester_id_idx').on(t.requesterId),
    index('friendships_addressee_id_idx').on(t.addresseeId),
  ],
)
