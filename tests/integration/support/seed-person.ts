// One person with a row in every table that holds a person's rows, for the
// account deletion proof (tests/integration/account-delete.pg.test.ts). That
// test reads the table list from the database, so a table added to the schema
// fails there until it is seeded here.

import { randomUUID } from 'node:crypto'
import { db } from '@/db'
import {
  accounts,
  calendarPrefs,
  checkIns,
  connections,
  conversations,
  dayRatings,
  eventSeries,
  eventTemplates,
  events,
  friendships,
  goalSeriesLinks,
  goalTargets,
  goals,
  googleEventLinks,
  googleImportCalendars,
  mcpAuditLog,
  measureEntries,
  measures,
  messages,
  oauthClients,
  oauthCodes,
  oauthGrants,
  oauthTokens,
  promotionGrants,
  promotions,
  pushSubscriptions,
  seriesMergeEvents,
  seriesMerges,
  sessions,
  sessionSharingChoices,
  tokenLedger,
  userGear,
  users,
  verificationTokens,
} from '@/db/schema'
import { storedCalendarId } from '@/lib/calendar-provider'
import { CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { encryptToken } from '@/lib/token-crypto'
import { OUTLOOK_SCOPES } from '@/server/outlook/config'

const DAY = '2026-12-01'
const TARGET_DAY = '2027-12-01'
const START = new Date('2026-12-01T09:00:00.000Z')
const END = new Date('2026-12-01T10:00:00.000Z')
const LATER = new Date('2027-12-01T09:00:00.000Z')
const RESOURCE = 'https://cybond.example.test/api/mcp'
const NOTE: readonly DetailBlock[] = [
  { id: 'note', kind: 'note', text: 'Bring water', shared: false },
]

export interface PersonSeed {
  readonly id: string
  readonly email: string
  readonly username: string | null
  readonly stripeCustomerId: string | null
}

/** The rows no person owns: a promotion and a connected app's registration. */
export interface SharedRows {
  readonly promotionId: string
  readonly clientId: string
}

export async function seedSharedRows(): Promise<SharedRows> {
  const promotionId = randomUUID()
  const clientId = 'dcr_account-delete-client'
  await db.insert(promotions).values({
    id: promotionId,
    code: 'WELCOME',
    label: 'Welcome',
    tokens: 100,
    kind: 'code',
    startsAt: START,
    endsAt: LATER,
  })
  await db.insert(oauthClients).values({
    id: clientId,
    kind: 'dcr',
    clientName: 'Assistant',
    redirectUris: ['https://client.example.test/cb'],
  })
  return { promotionId, clientId }
}

async function seedAccount(person: PersonSeed): Promise<void> {
  await db.insert(users).values({ ...person, name: `Name of ${person.id}`, bio: 'Hello' })
  await db.insert(accounts).values({
    userId: person.id,
    type: 'oidc',
    provider: 'google',
    providerAccountId: `google-${person.id}`,
    refresh_token: `refresh-${person.id}`,
    access_token: `access-${person.id}`,
  })
  // Another Google account than the one they sign in with.
  await db.insert(connections).values([
    {
      userId: person.id,
      provider: 'google',
      providerAccountId: `calendar-${person.id}`,
      refreshToken: encryptToken(`calendar-refresh-${person.id}`),
      scopes: CALENDAR_CONNECT_SCOPE,
    },
    {
      userId: person.id,
      provider: 'outlook',
      providerAccountId: `outlook-${person.id}`,
      refreshToken: encryptToken(`outlook-refresh-${person.id}`),
      scopes: OUTLOOK_SCOPES.join(' '),
    },
  ])
  await db
    .insert(sessions)
    .values({ sessionToken: `session-${person.id}`, userId: person.id, expires: LATER })
  // Stored in another case than the account's own address.
  await db.insert(verificationTokens).values({
    identifier: person.email.toUpperCase(),
    token: `verify-${person.id}`,
    expires: LATER,
  })
  await db.insert(pushSubscriptions).values({
    userId: person.id,
    endpoint: `https://push.example.test/${person.id}`,
    p256dh: 'key',
    auth: 'auth',
  })
  await db.insert(calendarPrefs).values({ userId: person.id, sharingSetupAt: START })
}

async function seedChatAndCredits(userId: string, promotionId: string): Promise<void> {
  const conversationId = randomUUID()
  await db.insert(conversations).values({ id: conversationId, userId, title: 'Plan my week' })
  await db.insert(messages).values([
    { conversationId, role: 'user', content: 'Hello', clientMessageId: randomUUID() },
    { conversationId, role: 'assistant', content: 'Hi' },
  ])
  const ledgerEntryId = randomUUID()
  await db.insert(tokenLedger).values({ id: ledgerEntryId, userId, type: 'promotion', amount: 100 })
  await db.insert(promotionGrants).values({ userId, promotionId, ledgerEntryId })
}

interface CalendarRows {
  readonly seriesId: string
  readonly eventId: string
}

async function seedCalendar(userId: string): Promise<CalendarRows> {
  const seriesId = randomUUID()
  const mergedSeriesId = randomUUID()
  const eventId = randomUUID()
  const rule = { freq: 'daily', startMinutes: 540, durationMin: 60 } as const
  await db
    .insert(eventSeries)
    .values({ id: seriesId, userId, title: 'Run', tracked: true, usesGear: true, ...rule })
  await db
    .insert(eventSeries)
    .values({ id: mergedSeriesId, userId, title: 'Jog', mergedIntoId: seriesId, ...rule })
  await db.insert(events).values([
    {
      id: eventId,
      userId,
      seriesId,
      title: 'Run in the park',
      location: 'Park',
      startAt: START,
      endAt: END,
      visibility: 'friends',
      details: NOTE,
      tracked: true,
    },
    { userId, title: 'Dentist', startAt: START, endAt: END, visibility: 'private' },
  ])
  const mergeId = randomUUID()
  await db.insert(seriesMerges).values({
    id: mergeId,
    userId,
    targetSeriesId: seriesId,
    targetCreated: false,
    sources: [
      { seriesId: mergedSeriesId, untilBefore: null, updatedAtBefore: START.toISOString() },
    ],
  })
  await db
    .insert(seriesMergeEvents)
    .values({ mergeId, eventId, fromSeriesId: mergedSeriesId, kind: 'reparented' })
  await db.insert(eventTemplates).values({
    userId,
    name: 'Easy run',
    title: 'Run',
    durationMinutes: 60,
    details: NOTE,
  })
  await db
    .insert(userGear)
    .values({ userId, name: 'Running shoes', nameKey: 'running shoes', seriesId })
  await db.insert(sessionSharingChoices).values({
    userId,
    seriesId,
    originalStartAt: START,
    timeZone: 'UTC',
    onRule: true,
    visibility: 'private',
  })
  return { seriesId, eventId }
}

async function seedGoals(userId: string, { seriesId, eventId }: CalendarRows): Promise<void> {
  const checkInId = randomUUID()
  await db.insert(checkIns).values({
    id: checkInId,
    userId,
    eventId,
    seriesId,
    occurredAt: START,
    results: [],
  })
  await db.insert(dayRatings).values({ userId, date: DAY, rating: 4, note: 'A good day' })
  const measureId = randomUUID()
  await db
    .insert(measures)
    .values({ id: measureId, userId, name: 'Distance', dimension: 'distance' })
  await db.insert(measureEntries).values({
    userId,
    measureId,
    value: 5,
    localDate: DAY,
    occurredAt: START,
    source: 'check_in',
    checkInId,
  })
  const goalId = randomUUID()
  await db.insert(goals).values({
    id: goalId,
    userId,
    title: 'Run 10 km',
    kind: 'milestone',
    startedOn: DAY,
    targetDate: TARGET_DAY,
    doneEventId: eventId,
    shareLevel: 'progress',
  })
  await db.insert(goalTargets).values({
    userId,
    goalId,
    measureId,
    position: 0,
    label: 'Run 10 km',
    kind: 'reach',
    window: 'entry',
    aggregation: 'latest',
    comparator: 'gte',
    value: 10,
  })
  await db.insert(goalSeriesLinks).values({ goalId, userId, seriesId, promptMeasureId: measureId })
}

async function seedImport(userId: string, calendarId: string, uid: string): Promise<void> {
  await db.insert(googleImportCalendars).values({
    userId,
    calendarId,
    summary: calendarId,
    accessRole: 'owner',
    isPrimary: true,
    selected: true,
  })
  const eventId = randomUUID()
  await db
    .insert(events)
    .values({ id: eventId, userId, title: 'Lunch', startAt: START, endAt: END })
  await db.insert(googleEventLinks).values({
    userId,
    calendarId,
    googleEventId: `event-${uid}`,
    kind: 'event',
    eventId,
    etag: 'etag',
    icalUid: uid,
  })
}

async function seedConnection(userId: string, clientId: string): Promise<void> {
  const grantId = randomUUID()
  const familyId = randomUUID()
  const scopes = ['cybond.read'] as const
  await db.insert(oauthGrants).values({
    id: grantId,
    userId,
    clientId,
    clientNameSnapshot: 'Assistant',
    redirectHost: 'client.example.test',
    scopes,
  })
  await db.insert(oauthCodes).values({
    codeHash: `code-${userId}`,
    grantId,
    clientId,
    redirectUri: 'https://client.example.test/cb',
    codeChallenge: 'challenge',
    resource: RESOURCE,
    scopes,
    familyId,
    expiresAt: LATER,
  })
  await db.insert(oauthTokens).values({
    id: randomUUID(),
    tokenHash: `token-${userId}`,
    kind: 'access',
    grantId,
    userId,
    clientId,
    familyId,
    scopes,
    resource: RESOURCE,
    expiresAt: LATER,
    familyExpiresAt: LATER,
  })
  await db.insert(mcpAuditLog).values({
    userId,
    grantId,
    clientName: 'Assistant',
    tool: 'create_event',
    targetId: randomUUID(),
    action: 'created an event',
    outcome: 'ok',
  })
}

/** Writes the person and a row of theirs in every table but `friendships`. */
export async function seedPerson(person: PersonSeed, shared: SharedRows): Promise<void> {
  await seedAccount(person)
  await seedChatAndCredits(person.id, shared.promotionId)
  await seedGoals(person.id, await seedCalendar(person.id))
  await seedImport(person.id, person.email.toLowerCase(), `uid-${person.id}`)
  const outlookId = storedCalendarId('outlook', `calendar-${person.id}`)
  await seedImport(person.id, outlookId, `outlook-uid-${person.id}`)
  await seedConnection(person.id, shared.clientId)
}

export async function seedFriendship(
  requesterId: string,
  addresseeId: string,
  status: 'pending' | 'accepted',
): Promise<void> {
  await db.insert(friendships).values({ requesterId, addresseeId, status })
}
