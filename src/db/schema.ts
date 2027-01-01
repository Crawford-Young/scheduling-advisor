import { sql, type SQL } from 'drizzle-orm'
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
  doublePrecision,
  foreignKey,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'
import { CONNECTION_PROVIDERS, CONNECTION_STATUSES } from '@/lib/connections'
import { MAX_TEMPLATE_NAME_LENGTH, MAX_TEMPLATE_TITLE_LENGTH } from '@/lib/event-templates'
import { MAX_GEAR_NAME_LENGTH } from '@/lib/gear'
import {
  GOOGLE_CALENDAR_ACCESS_ROLES,
  GOOGLE_LINK_KINDS,
  GOOGLE_LINK_STATES,
  GOOGLE_LINK_SUPPRESSIONS,
  MAX_IMPORT_ERROR_LENGTH,
  type GoogleImportSummary,
  type GoogleLinkKind,
} from '@/lib/google-import'
import type { CalendarDayOverrides } from '@/lib/schemas/calendar-prefs'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { DayVariant, SeriesSlot } from '@/lib/schemas/series-variants'
import type { CheckInResults } from '@/lib/schemas/session-plan'
import { MAX_WEEKLY_TARGET, MIN_WEEKLY_TARGET } from '@/lib/schemas/tracking'
import type { HeldDate } from '@/lib/session-sharing'
import type { McpScope } from '@/server/mcp/actor'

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
  // Goal display units (cybond-specs#39): display only, storage is canonical
  // (kg, km). Private like the goals they format.
  massUnit: text('mass_unit', { enum: ['kg', 'lb'] })
    .notNull()
    .default('kg'),
  distanceUnit: text('distance_unit', { enum: ['km', 'mi'] })
    .notNull()
    .default('km'),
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

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  // Serves the reads of one person's devices, and the user_id FK's ON DELETE
  // CASCADE. Migration 0064.
  (t) => [index('push_subscriptions_user_id_idx').on(t.userId)],
)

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

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: json('content').notNull(),
    // #878: the client's own uuid for a user turn, which a Retry or any resend
    // of the message sends again; the row keeps a server id of its own. User
    // rows stored before 0056 hold their own id here (the client's since
    // #885, copied by the migration). Null on reply and cut-off rows, and on a
    // turn from a tab that sent no id.
    clientMessageId: uuid('client_message_id'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    // One stored turn per client message per conversation: the route's
    // insert skips a conflict here, so a resend stores, runs and charges
    // nothing. NULLs stay distinct, so rows with no client id never collide.
    uniqueIndex('messages_conversation_client_message_id_idx').on(
      t.conversationId,
      t.clientMessageId,
    ),
  ],
)

export const tokenLedger = pgTable(
  'token_ledger',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // A plain text column: a new value needs no SQL change.
    type: text('type', {
      enum: ['monthly_grant', 'purchase', 'usage', 'promotion', 'refund'],
    }).notNull(),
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

// What stays of a deleted account's deals (cybond-specs#21): one row per deal it
// was credited with, so there is one signup deal per sign-in email and a deal's
// limit counts every grant given. A keyed hash of the email, the deal and the
// day: no user id, no email. The deal stays while a row points at it. Read and
// written by the server only; guard: tests/unit/deleted-account-grants-boundary.test.ts.
// Rules: docs/agents/promotions.md.
export const deletedAccountGrants = pgTable(
  'deleted_account_grants',
  {
    emailHash: text('email_hash').notNull(), // HMAC-SHA256, lower case hex
    promotionId: uuid('promotion_id')
      .notNull()
      .references(() => promotions.id),
    deletedOn: date('deleted_on', { mode: 'string' }).notNull(), // the UTC day
  },
  (t) => [
    primaryKey({ columns: [t.emailHash, t.promotionId] }),
    index('deleted_account_grants_promotion_id_idx').on(t.promotionId),
    check('deleted_account_grants_hash_format', sql`${t.emailHash} ~ '^[0-9a-f]{64}$'`),
  ],
)

// ── Event series (Wave 4) ────────────────────────────────────────────────────
// A recurrence RULE plus fill fields and a `generatedThrough` high-water mark.
// The sliding-window sweep materialises independent `events` rows from it — no
// field sync, no tombstones; a deleted occurrence never resurrects. See
// docs/scheduling-advisor/specs/2026-07-21-event-series-recurrence-design.md.
// A habit is a series with `tracked = true` (never a standalone event); the old
// `activities` template table was dropped in migration 0028 (habits slice 2).

// The range the write schema allows a weekly target (src/lib/schemas/tracking.ts),
// held on both tables that store one.
const WEEKLY_TARGET_RANGE = sql.raw(`BETWEEN ${MIN_WEEKLY_TARGET} AND ${MAX_WEEKLY_TARGET}`)

/** One Google series that a time of a Cybond series stands for (`event_series.import_from`). */
export interface ImportSource {
  /** Its Google id, the same for every part "this and following" made; null for the person's own. */
  readonly key: string | null
  // A merged series only: which of its times this is, on which weekdays, and
  // how many days later than Google's day it stands.
  readonly slot?: number
  readonly weekdays?: readonly number[]
  readonly shift?: number
}

export const eventSeries = pgTable(
  'event_series',
  {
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
    // My gear (#758): the person marks this series as one their gear serves, and
    // /me shows a gear section for it. Series-only: never stamped onto events.
    usesGear: boolean('uses_gear').notNull().default(false),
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
    // Minutes an "All in series" move shifted an imported series since its last
    // Google sync (#474); Google's skipped slots are shifted by it. A sync resets it to 0.
    importOffsetMin: integer('import_offset_min').notNull().default(0),
    // True once a Google Calendar import made this series or was linked to it, and
    // never set back: the choices made for its single sessions are then recorded
    // after its link is gone too (cybond-specs#66). Migration 0069; a row from
    // before it reads false until the next write that sets it.
    wasImported: boolean('was_imported').notNull().default(false),
    // Naive columns holding UTC: the insert default says so (#545), as
    // SERIES_STAMP does for every update (#473), whatever the session TimeZone.
    createdAt: timestamp('created_at')
      .notNull()
      .default(sql`(now() at time zone 'utc')`),
    updatedAt: timestamp('updated_at')
      .notNull()
      .default(sql`(now() at time zone 'utc')`),
    // Per-weekday overrides (cybond-specs#46, series-variants.ts): at most one
    // entry per weekday and slot, Sunday first, no `slot` meaning the series' own
    // time; an absent key uses the series' own value.
    // Part of the row, so a change stamps `updated_at` like any rule edit.
    dayVariants: jsonb('day_variants').$type<readonly DayVariant[]>().notNull().default([]),
    // The series this one was merged into (cybond-specs#46); null = not merged.
    // SET NULL: deleting the target leaves its former sources standing.
    mergedIntoId: uuid('merged_into_id').references((): AnyPgColumn => eventSeries.id, {
      onDelete: 'set null',
    }),
    // Extra times a day (cybond-specs#46, series-variants.ts), numbered from 1;
    // the series' own start and length are slot 0, never listed. A slot number is
    // never reused on its series, even once its slot is removed: occurrences kept
    // from it still carry the number (`events.series_slot`). Migration 0063;
    // nothing writes a slot yet, so every row holds [].
    slots: jsonb('slots').$type<readonly SeriesSlot[]>().notNull().default([]),
    // Which Google series each time of this series stands for, kept once its link
    // is gone (cybond-specs#91). Null = not from an import; [] = from one, with
    // nothing known to stand for. Migration 0072.
    importFrom: jsonb('import_from').$type<readonly ImportSource[]>(),
    // The imported days the person deleted, each '<YYYY-MM-DD> <key>'. Migration 0072.
    importSkips: text('import_skips').array(),
  },
  (t) => [
    check('event_series_day_variants_array', sql`jsonb_typeof(${t.dayVariants}) = 'array'`),
    check('event_series_slots_array', sql`jsonb_typeof(${t.slots}) = 'array'`),
    // NULL passes. Added NOT VALID by migration 0062 (#208).
    check('event_series_weekly_target_range', sql`${t.weeklyTarget} ${WEEKLY_TARGET_RANGE}`),
    index('event_series_merged_into_id_idx').on(t.mergedIntoId),
  ],
)

export const events = pgTable(
  'events',
  {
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
    // reminds again. A session that had already begun when its series was created
    // is stamped then, so no reminder goes out for it.
    reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    // The slot of its series this row was generated for (`event_series.slots`);
    // 0 = the series' own time, and every row with no series. Migration 0063.
    seriesSlot: smallint('series_slot').notNull().default(0),
    // Where a series session began before a person first moved it; null when they
    // never did, or once its series wrote it anew (cybond-specs#64).
    movedFromAt: timestamp('moved_from_at', { withTimezone: true, mode: 'date' }),
    // Whether a person chose what this session of a series shares: true from their own
    // change of it on, false for one shared as its series made it. Null = not known
    // (written before the column), read as the stricter of the two. Migration 0071.
    sharingByHand: boolean('sharing_by_hand'),
    // Whether its series made it at a start where a moved session stood; null = not
    // known, read as made there while a moved one stands beside it. Migration 0071.
    madeBesideMoved: boolean('made_beside_moved'),
    // The Google series, or one-off event, this session stands for
    // (cybond-specs#91). Null = not from an import; {} = it may hold Google's
    // text and stands for no known Google event. Never for another person, a
    // tool's answer or a log. Migration 0072.
    importKeys: text('import_keys').array(),
    // The Google day it stands for, never the one it was moved to; null = not known.
    importDay: date('import_day', { mode: 'string' }),
  },
  // (user_id, start_at) serves the per-user start reads (#373). (user_id, series_id,
  // start_at) serves the series slot reads in generation, series edits and the
  // Google import sync (#599). Migration 0046. (series_id) alone serves the
  // series_id FK's ON DELETE SET NULL, whose `where series_id = $1` names no
  // user_id, so neither index above applies to it (#659). Migration 0048.
  // (user_id, end_at) serves the due-reminder read, which runs on every
  // navigation: its `end_at > now` is the index range, so it reads only rows
  // not yet ended, where (user_id, start_at) walked every past row (#657).
  // Migration 0059. The weekly target holds the write schema's range or NULL;
  // added NOT VALID by migration 0062 (#208), like the series' own.
  // (start_at) over the timed events with a lead is for the push reminder
  // sender, which looks for due events across every user. `status` and
  // `reminder_sent_at` stay out of its predicate: a change to a column named
  // there is never a HOT update, so it writes to other indexes. Migration 0064.
  // (user_id, moved_from_at) over the moved sessions is for the reads of
  // src/server/generation.ts that look for a session by its start or the one it
  // was moved from: with it, both halves of that OR have an index. Migration 0069.
  (t) => [
    check('events_weekly_target_range', sql`${t.weeklyTarget} ${WEEKLY_TARGET_RANGE}`),
    index('events_user_start_idx').on(t.userId, t.startAt),
    index('events_user_series_start_idx').on(t.userId, t.seriesId, t.startAt),
    index('events_series_id_idx').on(t.seriesId),
    index('events_user_end_idx').on(t.userId, t.endAt),
    index('events_push_due_idx')
      .on(t.startAt)
      .where(sql`not ${t.allDay} and ${t.remindMinutesBefore} is not null`),
    index('events_user_moved_from_idx')
      .on(t.userId, t.movedFromAt)
      .where(sql`${t.movedFromAt} is not null`),
  ],
)

// ── Session sharing choices (cybond-specs#64) ───────────────────────────────
// The sharing a person chose for one session of an imported series, only the
// parts they made stricter, kept by the session's original start (never
// updated) so a changed rule still finds it. It names no event: rows come and
// go under it. OWNER-ONLY: no friend, profile, search, Cy or MCP shape reads
// it. Rules: src/lib/session-sharing.ts.
export const sessionSharingChoices = pgTable(
  'session_sharing_choices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    seriesId: uuid('series_id')
      .notNull()
      .references(() => eventSeries.id, { onDelete: 'cascade' }),
    originalStartAt: timestamp('original_start_at', {
      withTimezone: true,
      mode: 'date',
    }).notNull(),
    // The series' zone when the choice was made, UTC for a series with none.
    timeZone: text('time_zone').notNull(),
    seriesSlot: smallint('series_slot').notNull().default(0),
    // False for an extra date, one the rule does not place.
    onRule: boolean('on_rule').notNull(),
    // Each part: null, false or empty when the person did not choose it.
    visibility: text('visibility', { enum: ['friends', 'busy', 'private'] }),
    locationHidden: boolean('location_hidden').notNull().default(false),
    descriptionHidden: boolean('description_hidden').notNull().default(false),
    hiddenBlockIds: jsonb('hidden_block_ids').$type<readonly string[]>().notNull().default([]),
    heldDates: jsonb('held_dates').$type<readonly HeldDate[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('session_sharing_choices_session_unq').on(
      t.seriesId,
      t.originalStartAt,
      t.seriesSlot,
    ),
    index('session_sharing_choices_user_id_idx').on(t.userId),
    check(
      'session_sharing_choices_visibility_valid',
      sql`${t.visibility} IN ('friends','busy','private')`,
    ),
    check(
      'session_sharing_choices_hidden_block_ids_array',
      sql`jsonb_typeof(${t.hiddenBlockIds}) = 'array'`,
    ),
    check('session_sharing_choices_held_dates_array', sql`jsonb_typeof(${t.heldDates}) = 'array'`),
    check(
      'session_sharing_choices_part_chosen',
      sql`${t.visibility} IS NOT NULL OR ${t.locationHidden} OR ${t.descriptionHidden} OR ${t.hiddenBlockIds} <> '[]'::jsonb`,
    ),
  ],
)

// ── Check-ins (habits slice 1) ───────────────────────────────────────────────
// One per event occurrence (unique eventId) — a later edit updates the row.
// A check-in OUTLIVES its event: TTL and manual deletes null `eventId` (and a
// series delete nulls `seriesId`, recorded at write time) instead of
// cascading, so the weekly check-in measure survives. Unique still holds —
// Postgres treats NULLs as distinct. `routeId` names the SessionPlan route
// taken; `results` holds per-item outcomes. The (userId, occurredAt) index
// serves the per-person-per-week measure. (series_id) alone serves the
// series_id FK's ON DELETE SET NULL, whose `where series_id = $1` names no
// user_id, so the index above does not apply to it (#686). Migration 0049.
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
  (t) => [
    index('check_ins_user_id_occurred_at_idx').on(t.userId, t.occurredAt),
    index('check_ins_series_id_idx').on(t.seriesId),
  ],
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
    // The optional private day note (migration 0039). Same privacy as the
    // rating, and stricter in one way: no read but the owner's own Your days
    // query may select it. Length is capped in Zod (MAX_DAY_NOTE_LENGTH).
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    unique('day_ratings_user_date_unique').on(t.userId, t.date),
    check('day_ratings_rating_range', sql`${t.rating} BETWEEN 1 AND 5`),
  ],
)

// ── Goals (cybond-specs#39) ──────────────────────────────────────────────────
// A goal holds 1-12 targets; each target reads one measure, and each measure
// has many entries. Status is never stored: src/lib/goals/status.ts derives it
// from the entries, the target and "today". Values are CANONICAL (kg, km,
// minutes, count, a free number, done 0/1); src/lib/units.ts converts for
// display. OWNER-ONLY in slice 1: never in a friend, profile, search or Cy
// shape (docs/agents/goals.md). Children carry a composite FK
// (parent_id, user_id) so a cross-user row is impossible even by direct insert.

export const MEASURE_DIMENSIONS = ['mass', 'distance', 'duration', 'count', 'free', 'done'] as const
export const TARGET_KINDS = ['reach', 'change', 'above', 'below', 'range', 'checkpoint'] as const
export const TARGET_WINDOWS = ['entry', 'day', 'week', 'month'] as const
export const AGGREGATIONS = ['latest', 'sum', 'avg', 'min', 'max', 'count'] as const
export const SHARE_LEVELS = ['private', 'progress', 'values'] as const
export const ENTRY_SOURCES = ['manual', 'check_in', 'cy'] as const

export const measures = pgTable(
  'measures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Template ref ('body_weight', 'run_distance', ...); null = user-made.
    key: text('key'),
    name: text('name').notNull(),
    dimension: text('dimension', { enum: MEASURE_DIMENSIONS }).notNull(),
    // Label only (e.g. 'pages'); set exactly when dimension = 'free'.
    freeUnit: text('free_unit'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    unique('measures_id_user_unique').on(t.id, t.userId),
    uniqueIndex('measures_user_name_idx').on(t.userId, sql`lower(${t.name})`),
    uniqueIndex('measures_user_key_idx')
      .on(t.userId, t.key)
      .where(sql`${t.key} IS NOT NULL`),
    check(
      'measures_free_unit_iff_free',
      sql`(${t.dimension} = 'free') = (${t.freeUnit} IS NOT NULL)`,
    ),
  ],
)

export const measureEntries = pgTable(
  'measure_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    measureId: uuid('measure_id').notNull(),
    // CANONICAL unit; done = 0 | 1.
    value: doublePrecision('value').notNull(),
    // The bucketing key, stamped at write time in the viewer's zone.
    localDate: date('local_date', { mode: 'string' }).notNull(),
    // Orders entries within a day.
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    source: text('source', { enum: ENTRY_SOURCES }).notNull(),
    // Outlives the check-in, as check_ins outlives its event (slice 2).
    checkInId: uuid('check_in_id').references(() => checkIns.id, { onDelete: 'set null' }),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'measure_entries_measure_user_fk',
      columns: [t.measureId, t.userId],
      foreignColumns: [measures.id, measures.userId],
    }).onDelete('cascade'),
    index('measure_entries_user_measure_date_idx').on(t.userId, t.measureId, t.localDate),
    uniqueIndex('measure_entries_check_in_measure_idx')
      .on(t.checkInId, t.measureId)
      .where(sql`${t.checkInId} IS NOT NULL`),
    // Postgres sorts NaN above every number, so `< 1e6` also refuses NaN and Infinity.
    check('measure_entries_value_range', sql`${t.value} >= 0 AND ${t.value} < 1000000`),
  ],
)

export const goals = pgTable(
  'goals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    kind: text('kind', { enum: ['ongoing', 'milestone'] })
      .notNull()
      .default('ongoing'),
    // The viewer's local date at creation.
    startedOn: date('started_on', { mode: 'string' }).notNull(),
    // Milestone only (slice 3).
    targetDate: date('target_date', { mode: 'string' }),
    // The one-off event whose completion achieves a milestone (slice 3).
    doneEventId: uuid('done_event_id').references(() => events.id, { onDelete: 'set null' }),
    shareLevel: text('share_level', { enum: SHARE_LEVELS }).notNull().default('private'),
    // Provenance only (slice 3 templates).
    templateKeys: jsonb('template_keys').$type<readonly string[]>().notNull().default([]),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    unique('goals_id_user_unique').on(t.id, t.userId),
    index('goals_user_idx').on(t.userId),
    check(
      'goals_milestone_has_date',
      sql`(${t.kind} = 'milestone') = (${t.targetDate} IS NOT NULL)`,
    ),
    check(
      'goals_target_after_start',
      sql`${t.targetDate} IS NULL OR ${t.targetDate} > ${t.startedOn}`,
    ),
  ],
)

export const goalTargets = pgTable(
  'goal_targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id').notNull(),
    goalId: uuid('goal_id').notNull(),
    measureId: uuid('measure_id').notNull(),
    // Display order within the goal.
    position: smallint('position').notNull(),
    label: text('label').notNull(),
    kind: text('kind', { enum: TARGET_KINDS }).notNull(),
    window: text('window', { enum: TARGET_WINDOWS }).notNull(),
    aggregation: text('aggregation', { enum: AGGREGATIONS }).notNull(),
    // reach | checkpoint only.
    comparator: text('comparator', { enum: ['gte', 'lte'] }),
    // Canonical: threshold | signed delta (change) | range low.
    value: doublePrecision('value').notNull(),
    // Range high.
    valueHi: doublePrecision('value_hi'),
    // change: required, captured at create; reach: optional.
    baseline: doublePrecision('baseline'),
    // Null = the goal's startedOn.
    startsOn: date('starts_on', { mode: 'string' }),
    // reach optional, checkpoint required.
    dueOn: date('due_on', { mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'goal_targets_goal_user_fk',
      columns: [t.goalId, t.userId],
      foreignColumns: [goals.id, goals.userId],
    }).onDelete('cascade'),
    // A measure in use by a target cannot be deleted. NO ACTION, and in the
    // database DEFERRABLE INITIALLY DEFERRED (hand-added to 0038's SQL: drizzle
    // cannot express it), so the check runs at commit, after account deletion's
    // cascades from `users` have removed the targets too, whatever their order.
    foreignKey({
      name: 'goal_targets_measure_user_fk',
      columns: [t.measureId, t.userId],
      foreignColumns: [measures.id, measures.userId],
    }).onDelete('no action'),
    unique('goal_targets_goal_position_unique').on(t.goalId, t.position),
    index('goal_targets_measure_idx').on(t.measureId),
    check(
      'gt_range_shape',
      sql`(${t.kind} = 'range') = (${t.valueHi} IS NOT NULL) AND (${t.valueHi} IS NULL OR ${t.value} < ${t.valueHi})`,
    ),
    check(
      'gt_comparator_shape',
      sql`(${t.kind} IN ('reach','checkpoint')) = (${t.comparator} IS NOT NULL)`,
    ),
    check(
      'gt_change_shape',
      sql`${t.kind} <> 'change' OR (${t.baseline} IS NOT NULL AND ${t.value} <> 0)`,
    ),
    check('gt_checkpoint_due', sql`${t.kind} <> 'checkpoint' OR ${t.dueOn} IS NOT NULL`),
    check(
      'gt_dates_ordered',
      sql`${t.startsOn} IS NULL OR ${t.dueOn} IS NULL OR ${t.startsOn} < ${t.dueOn}`,
    ),
    // Maintain kinds judge each entry on its own, so no aggregation applies.
    check(
      'gt_entry_maintain',
      sql`${t.window} <> 'entry' OR ${t.kind} NOT IN ('above','below','range') OR ${t.aggregation} = 'latest'`,
    ),
  ],
)

// Slice 2 (habit links): a tracked series that works toward a goal.
export const goalSeriesLinks = pgTable(
  'goal_series_links',
  {
    goalId: uuid('goal_id').notNull(),
    userId: text('user_id').notNull(),
    seriesId: uuid('series_id')
      .notNull()
      .references(() => eventSeries.id, { onDelete: 'cascade' }),
    // The measure this habit's check-in asks for; app-checked as the user's own.
    promptMeasureId: uuid('prompt_measure_id').references(() => measures.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.goalId, t.seriesId] }),
    foreignKey({
      name: 'goal_series_links_goal_user_fk',
      columns: [t.goalId, t.userId],
      foreignColumns: [goals.id, goals.userId],
    }).onDelete('cascade'),
    index('goal_series_links_series_idx').on(t.userId, t.seriesId),
  ],
)

// ── Series merges (cybond-specs#46) ─────────────────────────────────────────
// One row per merge of several series into one, kept for undo. `sources` holds
// each source's state before the merge; `target_before` the target's own
// (null when the merge created it). `target_stamp_after` is naive like the
// `event_series.updated_at` it records, kept for diagnosis only: the sweep
// stamps the target, so undo compares the target's own fields, never this.

/** One event a merge moved, its sharing before, and its naive stamp as Postgres writes it in JSON. */
export interface MovedEventSharing {
  readonly eventId: string
  readonly visibility: (typeof events)['$inferSelect']['visibility']
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly updatedAt: string
}

/**
 * One Google Calendar link of a merged source as it stood before the merge took
 * it off the import (cybond-specs#90), its stamps naive as Postgres writes them in JSON.
 */
export interface MergedLink {
  readonly id: string
  readonly kind: GoogleLinkKind
  readonly state: 'active' | 'detached'
  readonly etag: string
  readonly eventId: string | null
  readonly releasedAt: string | null
  readonly updatedAt: string
  /** The merge wrote where its event began (`events.moved_from_at`), so Undo clears it. */
  readonly movedFromSet: boolean
}

/** One merged source as it stood before the merge, instants as ISO strings. */
export interface SeriesMergeSource {
  readonly seriesId: string
  readonly untilBefore: string | null
  readonly updatedAtBefore: string
  /** Its moved events' sharing. Absent on a merge made before it was kept: Undo then leaves sharing alone. */
  readonly sharingBefore?: readonly MovedEventSharing[]
  /** Sharing was set through the merged series since, so Undo keeps it on this source. */
  readonly sharingSet?: true
  /** Its Google Calendar links. Absent for a source that had none. */
  readonly links?: readonly MergedLink[]
  /** The first number the merge gave a time of its own. Absent when it gave none. */
  readonly firstSlot?: number
  /** The latest session then planned, which the merged series does not end before. */
  readonly lastPlanned?: string
  /** The add record that lists its planned sessions, for a source kept aside. */
  readonly listedBy?: string
}

const SERIES_MERGE_EVENT_KINDS = ['reparented', 'inserted'] as const

export const seriesMerges = pgTable(
  'series_merges',
  {
    id: uuid('id').primaryKey(), // chosen in code, before the batch
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetSeriesId: uuid('target_series_id')
      .notNull()
      .references(() => eventSeries.id, { onDelete: 'cascade' }),
    targetCreated: boolean('target_created').notNull(),
    targetBefore: jsonb('target_before'),
    sources: jsonb('sources').$type<readonly SeriesMergeSource[]>().notNull(),
    mergedAt: timestamp('merged_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    targetStampAfter: timestamp('target_stamp_after'),
    undoneAt: timestamp('undone_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('series_merges_user_idx').on(t.userId, t.mergedAt),
    // The target's delete cascades here, so the FK side is indexed.
    index('series_merges_target_series_id_idx').on(t.targetSeriesId),
  ],
)

// The events a merge touched: moved from a source (`reparented`, the source in
// `from_series_id`, null = was a one-off) or written new (`inserted`). No FK on
// `event_id` or `from_series_id`: either row may be deleted after the merge.
export const seriesMergeEvents = pgTable(
  'series_merge_events',
  {
    mergeId: uuid('merge_id')
      .notNull()
      .references(() => seriesMerges.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').notNull(),
    fromSeriesId: uuid('from_series_id'),
    kind: text('kind', { enum: SERIES_MERGE_EVENT_KINDS }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.mergeId, t.eventId] }),
    check(
      'series_merge_events_kind_valid',
      sql`${t.kind} IN (${sqlLiterals(SERIES_MERGE_EVENT_KINDS)})`,
    ),
  ],
)

// ── My gear ──────────────────────────────────────────────────────────────────
// What a person owns, one row per item. `name` is the display form and
// `name_key` the matching form (src/lib/gear.ts normalises both); a name
// exists once per person whatever its series, since the series is only where
// the item is shown. OWNER-ONLY: never in a friend, profile, search or MCP
// shape; Cy reads the owner's own (tests/unit/gear-privacy.test.ts,
// docs/agents/gear.md). Account deletion cascades.
const GEAR_NAME_LENGTH_RANGE = sql.raw(`BETWEEN 1 AND ${MAX_GEAR_NAME_LENGTH}`)

export const userGear = pgTable(
  'user_gear',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    // The series this item is shown under (#758). Null, an unmarked series or a
    // deleted one (the FK nulls it) all mean Other: no item is ever lost.
    seriesId: uuid('series_id').references(() => eventSeries.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    unique('user_gear_user_name_key_unique').on(t.userId, t.nameKey),
    index('user_gear_series_id_idx').on(t.seriesId),
    check('user_gear_name_length', sql`char_length(${t.name}) ${GEAR_NAME_LENGTH_RANGE}`),
    check('user_gear_name_key_length', sql`char_length(${t.nameKey}) ${GEAR_NAME_LENGTH_RANGE}`),
  ],
)

// ── My templates (cybond-specs#31) ───────────────────────────────────────────
// A person's own event templates: only the event's title, duration, color and
// detail blocks are kept (never attendees, location, visibility, series links
// or check-ins), plus the gear the person says it needs. OWNER-ONLY: never in a
// friend, profile, search or MCP shape; Cy reads only the signed-in person's own
// (server/queries/cy-templates.ts). Guard: tests/unit/event-templates-privacy.test.ts,
// docs/agents/event-templates.md. The 50-per-person cap lives in the insert.
// Account deletion cascades.
export const eventTemplates = pgTable(
  'event_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    title: text('title').notNull(),
    durationMinutes: integer('duration_minutes').notNull(),
    // An all-day template (#368): applying it makes an all-day event; its
    // duration_minutes is then the whole day.
    allDay: boolean('all_day').notNull().default(false),
    color: text('color'),
    details: jsonb('details').$type<readonly DetailBlock[]>().notNull().default([]),
    // Gear names, cleaned and capped by lib/event-templates.ts before every write.
    needs: jsonb('needs').$type<readonly string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    index('event_templates_user_id_idx').on(t.userId),
    check(
      'event_templates_name_length',
      sql`char_length(${t.name}) BETWEEN 1 AND ${sql.raw(String(MAX_TEMPLATE_NAME_LENGTH))}`,
    ),
    check(
      'event_templates_title_length',
      sql`char_length(${t.title}) BETWEEN 1 AND ${sql.raw(String(MAX_TEMPLATE_TITLE_LENGTH))}`,
    ),
    check('event_templates_duration_positive', sql`${t.durationMinutes} > 0`),
    check('event_templates_needs_array', sql`jsonb_typeof(${t.needs}) = 'array'`),
  ],
)

// ── Site blocking (#841) ─────────────────────────────────────────────────────
// The sites a person blocks, one row per domain, with the event titles during
// which each is open (an empty list: never). Titles, not ids, so a rule holds
// for every event of that name. OWNER-ONLY: never in a friend, profile, search,
// Cy or MCP shape. Guard: tests/unit/site-blocking-privacy.test.ts. Account
// deletion cascades. The unique index serves the per-person read.
const SITE_DOMAIN_MAX_LENGTH = 253

export const siteBlockRules = pgTable(
  'site_block_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull(), // a bare host name, lower case, punycode
    unblockTitles: jsonb('unblock_titles').$type<readonly string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('site_block_rules_user_domain_unq').on(t.userId, t.domain),
    check(
      'site_block_rules_domain_length',
      sql`char_length(${t.domain}) BETWEEN 1 AND ${sql.raw(String(SITE_DOMAIN_MAX_LENGTH))}`,
    ),
    check('site_block_rules_domain_lowercase', sql`${t.domain} = lower(${t.domain})`),
    check('site_block_rules_unblock_titles_array', sql`jsonb_typeof(${t.unblockTitles}) = 'array'`),
  ],
)

// ── Connections (cybond-specs#63) ─────────────────────────────────────────────

const CONNECTION_PROVIDER_LITERALS = sql.raw(CONNECTION_PROVIDERS.map((p) => `'${p}'`).join(','))
const CONNECTION_STATUS_LITERALS = sql.raw(CONNECTION_STATUSES.map((s) => `'${s}'`).join(','))

// A person's outside calendar account, apart from how they sign in: one per
// provider. Both tokens are AES-256-GCM ciphertext (`src/lib/token-crypto.ts`),
// which the CHECK holds. An `active` row has a refresh token; a
// `reconnect_needed` one has no tokens and stays so the person is told. Read and
// written only through `src/server/connections/store.ts`. Disconnect deletes it.
export const connections = pgTable(
  'connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: CONNECTION_PROVIDERS }).notNull(),
    // The provider's stable id for the account, never its email.
    providerAccountId: text('provider_account_id').notNull(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
    // Space separated, as the provider granted them.
    scopes: text('scopes').notNull(),
    status: text('status', { enum: CONNECTION_STATUSES }).notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('connections_user_provider_unq').on(t.userId, t.provider),
    check('connections_provider_valid', sql`${t.provider} IN (${CONNECTION_PROVIDER_LITERALS})`),
    check('connections_status_valid', sql`${t.status} IN (${CONNECTION_STATUS_LITERALS})`),
    check(
      'connections_tokens_encrypted',
      sql`${t.accessToken} LIKE 'v1:%' AND ${t.refreshToken} LIKE 'v1:%'`,
    ),
    check(
      'connections_status_matches_tokens',
      sql`(${t.status} = 'active') = (${t.refreshToken} IS NOT NULL) AND (${t.status} = 'active' OR ${t.accessToken} IS NULL)`,
    ),
  ],
)

// ── Google Calendar import (cybond-specs#44) ─────────────────────────────────
// Google to Cybond, one way. OWNER-ONLY: no friend, profile, search, Cy or MCP
// shape reads either table. Model and rules: docs/agents/google-import.md.
const GOOGLE_ACCESS_ROLE_LITERALS = sql.raw(
  GOOGLE_CALENDAR_ACCESS_ROLES.map((role) => `'${role}'`).join(','),
)
const GOOGLE_LINK_KIND_LITERALS = sql.raw(GOOGLE_LINK_KINDS.map((kind) => `'${kind}'`).join(','))
const GOOGLE_LINK_STATE_LITERALS = sql.raw(
  GOOGLE_LINK_STATES.map((state) => `'${state}'`).join(','),
)
const GOOGLE_LINK_SUPPRESSION_LITERALS = sql.raw(
  GOOGLE_LINK_SUPPRESSIONS.map((suppression) => `'${suppression}'`).join(','),
)
// Google's alias for a person's primary calendar. Rows store the calendarList
// id (the address) instead, so one calendar never has two keys.
const GOOGLE_PRIMARY_ALIAS = sql.raw(`'primary'`)

// One row per person per Google calendar they have seen in the picker. A
// selected row is synced. `sync_token` is Google's nextSyncToken (null = the
// next run is a full list; a 410 clears it). `first_synced_at` stays set after a
// 410, so the title-and-start match against existing Cybond events runs on the
// first full sync only. `sync_locked_until` is a lease: the on-read sync (a
// calendar page, Cy or MCP schedule read) and "Sync now" claim it with one
// conditional UPDATE, so two runs never import the same calendar at once. `calendar_id` is the calendarList id, never the
// `primary` alias (CHECKed). Deselect and disconnect keep the row (selected =
// false) and detach its links. Account deletion cascades; deleting a row drops
// its links (the Cybond rows stay, as plain rows).
export const googleImportCalendars = pgTable(
  'google_import_calendars',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    calendarId: text('calendar_id').notNull(),
    summary: text('summary').notNull(),
    timeZone: text('time_zone'),
    accessRole: text('access_role', { enum: GOOGLE_CALENDAR_ACCESS_ROLES }).notNull(),
    isPrimary: boolean('is_primary').notNull().default(false),
    selected: boolean('selected').notNull().default(false),
    syncToken: text('sync_token'),
    firstSyncedAt: timestamp('first_synced_at', { withTimezone: true, mode: 'date' }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true, mode: 'date' }),
    lastSummary: jsonb('last_summary').$type<GoogleImportSummary>(),
    syncLockedUntil: timestamp('sync_locked_until', { withTimezone: true, mode: 'date' }),
    // Google's calendar colour (calendarList `backgroundColor`, #674): a
    // `#rrggbb` hex checked by its writers (`googleCalendarColor`), or null.
    backgroundColor: text('background_color'),
    // Adoption cursor (#377): the (released_at, id) keyset of the last released
    // google_event_links row this calendar looked up. No FK: it outlives the link.
    adoptCursorReleasedAt: timestamp('adopt_cursor_released_at', {
      withTimezone: true,
      mode: 'date',
    }),
    adoptCursorLinkId: uuid('adopt_cursor_link_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'google_import_calendars_pk', columns: [t.userId, t.calendarId] }),
    index('google_import_calendars_selected_idx')
      .on(t.lastSyncedAt)
      .where(sql`${t.selected}`),
    check(
      'google_import_calendars_access_role_valid',
      sql`${t.accessRole} IN (${GOOGLE_ACCESS_ROLE_LITERALS})`,
    ),
    check(
      'google_import_calendars_calendar_id_not_alias',
      sql`${t.calendarId} <> ${GOOGLE_PRIMARY_ALIAS}`,
    ),
    check(
      'google_import_calendars_last_error_length',
      sql`char_length(${t.lastError}) <= ${sql.raw(String(MAX_IMPORT_ERROR_LENGTH))}`,
    ),
  ],
)

// One row per imported Google item, keyed by Google's id within its calendar:
// re-import upserts on the unique key and never duplicates. At most one of
// `event_id` / `series_id` is set, and `kind` fixes which (GOOGLE_LINK_KINDS).
// A `fallback` master (one Cybond cannot repeat) has neither: its instances
// are `instance` rows, and `expanded_through` says how far they go.
// Instance rows (`override`, `instance`, `cancelled`) carry their master's id in
// `recurring_event_id` and Google's `originalStartTime` in `original_start_at`,
// the slot a rule rebuild must leave alone. Google instance ids differ from the
// master's id, so an instance and its master never collide on the key.
// `exdates` holds a master's EXDATE instants (ISO strings) between fetches.
// `state` (GOOGLE_LINK_STATES): a `suppressed` link maps its Google id to
// nothing (a first-sync match, or a row the person deleted), and a `detached`
// one belongs to a deselected calendar and keeps its target. A Cybond delete of
// the event or series SETs the target NULL and keeps the link, so a resync never
// brings the row back; the CHECKs allow that target-less row, so the person's
// delete never fails, and the sync marks it suppressed when it next sees it.
// `suppression` (GOOGLE_LINK_SUPPRESSIONS, #406) says which a suppressed link
// is: Restore clears only `deleted`, so it never duplicates a `match`. NULL on
// every other state, and on a suppressed link of no known kind (kept by Restore).
export const googleEventLinks = pgTable(
  'google_event_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    calendarId: text('calendar_id').notNull(),
    googleEventId: text('google_event_id').notNull(),
    recurringEventId: text('recurring_event_id'),
    originalStartAt: timestamp('original_start_at', { withTimezone: true, mode: 'date' }),
    kind: text('kind', { enum: GOOGLE_LINK_KINDS }).notNull(),
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'set null' }),
    seriesId: uuid('series_id').references(() => eventSeries.id, { onDelete: 'set null' }),
    etag: text('etag').notNull(),
    exdates: jsonb('exdates').$type<readonly string[]>().notNull().default([]),
    state: text('state', { enum: GOOGLE_LINK_STATES }).notNull().default('active'),
    suppression: text('suppression', { enum: GOOGLE_LINK_SUPPRESSIONS }),
    expandedThrough: timestamp('expanded_through', { withTimezone: true, mode: 'date' }),
    // Google's iCalUID: one meeting across calendars. Null until a sync reads it (#377).
    icalUid: text('ical_uid'),
    // A released link owns nothing, so another calendar may import or adopt its item (#377).
    // Set on every link Google's delete suppressed or ended; a deselect will set it too.
    releasedAt: timestamp('released_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    unique('google_event_links_user_calendar_event_unique').on(
      t.userId,
      t.calendarId,
      t.googleEventId,
    ),
    foreignKey({
      name: 'google_event_links_calendar_fk',
      columns: [t.userId, t.calendarId],
      foreignColumns: [googleImportCalendars.userId, googleImportCalendars.calendarId],
    }).onDelete('cascade'),
    index('google_event_links_master_idx')
      .on(t.userId, t.calendarId, t.recurringEventId)
      .where(sql`${t.recurringEventId} IS NOT NULL`),
    uniqueIndex('google_event_links_event_id_unique').on(t.eventId),
    index('google_event_links_series_id_idx').on(t.seriesId),
    index('google_event_links_user_ical_uid_idx')
      .on(t.userId, t.icalUid)
      .where(sql`${t.icalUid} IS NOT NULL`),
    uniqueIndex('google_event_links_series_master_unique')
      .on(t.seriesId)
      .where(sql`${t.kind} = 'series'`),
    // At most one target, never "exactly one": ON DELETE SET NULL is an UPDATE
    // these CHECKs see, so requiring a target would make the person's delete fail.
    check(
      'google_event_links_target_count',
      sql`num_nonnulls(${t.eventId}, ${t.seriesId}) <= CASE WHEN ${t.kind} = 'fallback' OR ${t.state} = 'suppressed' THEN 0 ELSE 1 END`,
    ),
    check('google_event_links_state_valid', sql`${t.state} IN (${GOOGLE_LINK_STATE_LITERALS})`),
    check(
      'google_event_links_suppression_valid',
      sql`${t.suppression} IN (${GOOGLE_LINK_SUPPRESSION_LITERALS})`,
    ),
    check('google_event_links_kind_valid', sql`${t.kind} IN (${GOOGLE_LINK_KIND_LITERALS})`),
    check(
      'google_event_links_kind_shape',
      sql`CASE ${t.kind}
        WHEN 'event' THEN ${t.seriesId} IS NULL AND ${t.recurringEventId} IS NULL AND ${t.originalStartAt} IS NULL
        WHEN 'series' THEN ${t.eventId} IS NULL AND ${t.recurringEventId} IS NULL AND ${t.originalStartAt} IS NULL
        WHEN 'cancelled' THEN ${t.eventId} IS NULL AND ${t.recurringEventId} IS NOT NULL AND ${t.originalStartAt} IS NOT NULL
        WHEN 'fallback' THEN ${t.eventId} IS NULL AND ${t.seriesId} IS NULL AND ${t.recurringEventId} IS NULL AND ${t.originalStartAt} IS NULL
        ELSE ${t.seriesId} IS NULL AND ${t.recurringEventId} IS NOT NULL AND ${t.originalStartAt} IS NOT NULL
      END`,
    ),
    check(
      'google_event_links_exdates_series_only',
      sql`jsonb_typeof(${t.exdates}) = 'array' AND (${t.kind} = 'series' OR ${t.exdates} = '[]'::jsonb)`,
    ),
    check(
      'google_event_links_expanded_through_fallback_only',
      sql`${t.expandedThrough} IS NULL OR ${t.kind} = 'fallback'`,
    ),
    check(
      'google_event_links_calendar_id_not_alias',
      sql`${t.calendarId} <> ${GOOGLE_PRIMARY_ALIAS}`,
    ),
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

// ── MCP connector OAuth (cybond-specs#37) ────────────────────────────────────
// Cybond is the OAuth authorization server for its hosted MCP connector.
// Cybond-issued secrets (codes, access and refresh tokens) are stored ONLY as
// SHA-256 hex hashes: never the plaintext, in any column. Every instant is a
// timestamptz; every user_id cascades on account delete. The CHECK literals
// below are schema: changing one needs its own migration.
// tests/integration/oauth-schema.pg.test.ts holds the constraints on Postgres.
const OAUTH_CLIENT_ID_MAX_LENGTH = 255
const OAUTH_CLIENT_NAME_MAX_LENGTH = 80
const OAUTH_REDIRECT_URIS_MAX = 5
const OAUTH_CLIENT_KINDS = ['dcr', 'cimd'] as const
const OAUTH_TOKEN_KINDS = ['access', 'refresh'] as const
// Why a token stopped working. Refresh reuse detection reads `rotated`.
const OAUTH_REVOKED_REASONS = [
  'rotated',
  'reuse',
  'code_replay',
  'client_revoked',
  'user_revoked',
] as const
// Mirrors `ToolOutcome` (src/server/mcp/tool.ts); schema-oauth.test.ts pins the two equal.
const MCP_AUDIT_OUTCOMES = [
  'ok',
  'plan_inactive',
  'missing_scope',
  'write_blocked',
  'invalid_input',
  'refused',
  'error',
] as const

/** A fixed list as SQL string literals, for an IN (...) CHECK. Constants only, never input. */
function sqlLiterals(values: readonly string[]): SQL {
  return sql.raw(values.map((value) => `'${value}'`).join(','))
}

// A DCR client (`dcr_` + random) or a CIMD client, whose id is its https
// metadata URL. Holds no secret: every client is public (PKCE S256).
export const oauthClients = pgTable(
  'oauth_clients',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: OAUTH_CLIENT_KINDS }).notNull(),
    clientName: text('client_name').notNull(), // sanitised: control and bidi characters stripped
    redirectUris: jsonb('redirect_uris').$type<readonly string[]>().notNull(), // https or loopback http
    clientUri: text('client_uri'), // shown as text, never fetched
    // CIMD cache: when the metadata was last fetched, and until when it may be reused.
    metadataFetchedAt: timestamp('metadata_fetched_at', { withTimezone: true, mode: 'date' }),
    metadataExpiresAt: timestamp('metadata_expires_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    check('oauth_clients_kind_valid', sql`${t.kind} IN (${sqlLiterals(OAUTH_CLIENT_KINDS)})`),
    check('oauth_clients_kind_matches_id', sql`(${t.kind} = 'cimd') = (${t.id} LIKE 'https://%')`),
    check(
      'oauth_clients_id_length',
      sql`char_length(${t.id}) <= ${sql.raw(String(OAUTH_CLIENT_ID_MAX_LENGTH))}`,
    ),
    check(
      'oauth_clients_client_name_length',
      sql`char_length(${t.clientName}) BETWEEN 1 AND ${sql.raw(String(OAUTH_CLIENT_NAME_MAX_LENGTH))}`,
    ),
    check(
      'oauth_clients_redirect_uris_count',
      sql`CASE WHEN jsonb_typeof(${t.redirectUris}) = 'array' THEN jsonb_array_length(${t.redirectUris}) BETWEEN 1 AND ${sql.raw(String(OAUTH_REDIRECT_URIS_MAX))} ELSE false END`,
    ),
    index('oauth_clients_kind_created_idx').on(t.kind, t.createdAt),
  ],
)

// One row per (user, client) connection: one "Connected apps" entry. A
// revoke stamps `revoked_at`; a reconnect after it is a new row.
export const oauthGrants = pgTable(
  'oauth_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    clientNameSnapshot: text('client_name_snapshot').notNull(), // what the user approved
    redirectHost: text('redirect_host').notNull(), // shown in Settings
    scopes: jsonb('scopes').$type<readonly McpScope[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    // One LIVE connection per user and client; the consent upsert's ON CONFLICT target.
    uniqueIndex('oauth_grants_user_client_live')
      .on(t.userId, t.clientId)
      .where(sql`${t.revokedAt} IS NULL`),
    index('oauth_grants_user_idx').on(t.userId),
  ],
)

// An authorization code: 60 s, single use (`used_at` is set by the redeem UPDATE).
export const oauthCodes = pgTable(
  'oauth_codes',
  {
    codeHash: text('code_hash').primaryKey(), // SHA-256 hex of the code
    grantId: uuid('grant_id')
      .notNull()
      .references(() => oauthGrants.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    redirectUri: text('redirect_uri').notNull(), // compared exactly
    codeChallenge: text('code_challenge').notNull(), // S256 only
    resource: text('resource').notNull(),
    scopes: jsonb('scopes').$type<readonly McpScope[]>().notNull(),
    familyId: uuid('family_id').notNull(), // chosen in code; the tokens inherit it
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [index('oauth_codes_expires_idx').on(t.expiresAt)],
)

// Access and refresh tokens. `user_id` is denormalised from the grant for the
// verifier's one-query hot path. `replaced_by` is NOT a foreign key: the
// rotate UPDATE names the successor before the successor row is inserted.
export const oauthTokens = pgTable(
  'oauth_tokens',
  {
    id: uuid('id').primaryKey(), // chosen in code, before the insert
    tokenHash: text('token_hash').notNull().unique('oauth_tokens_token_hash_unique'), // SHA-256 hex
    kind: text('kind', { enum: OAUTH_TOKEN_KINDS }).notNull(),
    grantId: uuid('grant_id')
      .notNull()
      .references(() => oauthGrants.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    familyId: uuid('family_id').notNull(),
    scopes: jsonb('scopes').$type<readonly McpScope[]>().notNull(),
    resource: text('resource').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    // The family's absolute cap, copied on every rotation.
    familyExpiresAt: timestamp('family_expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    revokedReason: text('revoked_reason', { enum: OAUTH_REVOKED_REASONS }),
    replacedBy: uuid('replaced_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    check('oauth_tokens_kind_valid', sql`${t.kind} IN (${sqlLiterals(OAUTH_TOKEN_KINDS)})`),
    check(
      'oauth_tokens_revoked_reason_valid',
      sql`${t.revokedReason} IN (${sqlLiterals(OAUTH_REVOKED_REASONS)})`,
    ),
    index('oauth_tokens_family_idx').on(t.familyId),
    index('oauth_tokens_grant_idx').on(t.grantId),
    index('oauth_tokens_expires_idx').on(t.expiresAt),
  ],
)

// One row per MCP write tool call, refusals included (the `afterWrite` hook).
// `client_name` is a snapshot, so a row outlives its grant (`grant_id` set
// null). `action` is server-built fixed vocabulary; an event's title is never
// copied here, only joined live through `target_id`.
export const mcpAuditLog = pgTable(
  'mcp_audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    grantId: uuid('grant_id').references(() => oauthGrants.id, { onDelete: 'set null' }),
    clientName: text('client_name').notNull(),
    tool: text('tool').notNull(),
    targetId: uuid('target_id'), // event or series id
    action: text('action').notNull(),
    outcome: text('outcome', { enum: MCP_AUDIT_OUTCOMES }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    check('mcp_audit_log_outcome_valid', sql`${t.outcome} IN (${sqlLiterals(MCP_AUDIT_OUTCOMES)})`),
    index('mcp_audit_user_created_idx').on(t.userId, t.createdAt),
    // Each grant's newest rows, read under a LIMIT by Connected apps (#337): `id`
    // makes a backward scan the read's whole ORDER BY (created_at DESC, id DESC),
    // so the LIMIT sits on the scan with no sort. Its `grant_id` also serves that
    // FK's ON DELETE SET NULL. Migration 0063.
    index('mcp_audit_grant_created_idx').on(t.grantId, t.createdAt, t.id),
  ],
)
