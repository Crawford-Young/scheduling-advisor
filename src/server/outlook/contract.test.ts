// @vitest-environment node
// The Outlook client against the fake Microsoft over real HTTP (cybond-specs#62):
// connect, refresh and read, with nothing mocked but the app's own origin.
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { http, passthrough } from 'msw'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/env', () => ({ env: { NEXT_PUBLIC_APP_URL: 'https://app.example.test' } }))

import { mapGoogleRecurrence } from '@/lib/google-rrule'
import { server as mockServer } from '../../../tests/mocks/server'
import {
  FAKE_MICROSOFT_ACCOUNT,
  FAKE_MICROSOFT_ACCOUNT_COOKIE,
  FAKE_MICROSOFT_CLIENT,
  FAKE_MICROSOFT_REFUSAL_COOKIE,
  FAKE_OUTLOOK_ONE_OFF,
  FAKE_OUTLOOK_PRIMARY,
  FAKE_OUTLOOK_SERIES,
  FAKE_OUTLOOK_TEAM,
  createFakeMicrosoft,
} from '../../../tests/e2e/support/fake-microsoft.mjs'
import { newConnectTicket } from '@/server/connections/connect-cookie'
import {
  confirmOutlookEvents,
  getOutlookEvent,
  listOutlookCalendars,
  listOutlookEvents,
  listOutlookEventsByUid,
  listOutlookInstances,
} from './graph'
import {
  connectRefusalOf,
  connectUrl,
  exchangeCode,
  refreshTokens,
  type OutlookTokens,
} from './oauth'

const DAY_MS = 86_400_000
const credentials = {
  clientId: FAKE_MICROSOFT_CLIENT.id,
  clientSecret: FAKE_MICROSOFT_CLIENT.secret,
}
const team = FAKE_OUTLOOK_TEAM.id
let fake: Server
let root: string

beforeAll(async () => {
  fake = createFakeMicrosoft()
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const { port } = fake.address() as AddressInfo
  root = `http://127.0.0.1:${port}/`
  vi.stubEnv('E2E_MICROSOFT_API_ROOT', root)
})
// The shared setup drops handlers after each test.
beforeEach(() => mockServer.use(http.all(`${root}*`, () => passthrough())))
afterAll(async () => {
  vi.unstubAllEnvs()
  await new Promise((resolve) => fake.close(resolve))
})

/** Opens the consent page in a browser with these cookies, and reads where it sends the person. */
async function answer(cookie: string) {
  const now = new Date()
  const ticket = newConnectTicket({
    userId: 'user-1',
    returnTo: '/settings',
    nowSeconds: Math.floor(now.getTime() / 1000),
  })
  const back = await fetch(connectUrl(credentials.clientId, ticket), {
    redirect: 'manual',
    headers: { cookie },
  })
  const location = new URL(back.headers.get('location')!)
  expect(location.pathname).toBe('/api/connect/outlook/callback')
  expect(location.searchParams.get('state')).toBe(ticket.state)
  return { params: location.searchParams, ticket, now }
}

async function agree(cookie = '') {
  const { params, ticket, now } = await answer(cookie)
  return { credentials, code: params.get('code')!, ticket, now }
}

async function connect(): Promise<OutlookTokens> {
  const result = await exchangeCode(await agree())
  if (result.kind !== 'connected') throw new Error(result.reason)
  expect(result.account).toEqual({
    id: `${FAKE_MICROSOFT_ACCOUNT.tid}.${FAKE_MICROSOFT_ACCOUNT.sub}`,
    email: FAKE_MICROSOFT_ACCOUNT.email,
  })
  return result.tokens
}

describe('connecting', () => {
  it('spends a code once, and only with its own verifier', async () => {
    const args = await agree()
    await expect(exchangeCode(args)).resolves.toMatchObject({ kind: 'connected' })
    await expect(exchangeCode(args)).resolves.toEqual({ kind: 'refused', reason: 'expired' })
    const stolen = await agree()
    await expect(
      exchangeCode({ ...stolen, ticket: { ...stolen.ticket, verifier: 'x'.repeat(43) } }),
    ).resolves.toEqual({ kind: 'refused', reason: 'expired' })
  })

  it('connects the account the browser is signed in to', async () => {
    const args = await agree(`${FAKE_MICROSOFT_ACCOUNT_COOKIE}=someone-else`)
    await expect(exchangeCode(args)).resolves.toMatchObject({
      account: { id: `${FAKE_MICROSOFT_ACCOUNT.tid}.someone-else` },
    })
  })

  it.each(['cancelled', 'admin-approval'])('comes back %s when it is', async (reason) => {
    const { params } = await answer(`${FAKE_MICROSOFT_REFUSAL_COOKIE}=${reason}`)
    expect(params.has('code')).toBe(false)
    expect(connectRefusalOf(params.get('error')!, params.get('error_description'))).toBe(reason)
  })

  it('refreshes with the newest refresh token, and reconnects with a spent one', async () => {
    const { refreshToken } = await connect()
    const now = new Date()
    const first = await refreshTokens({ credentials, refreshToken, now })
    if (first.kind !== 'refreshed') throw new Error(first.kind)
    expect(first.tokens.refreshToken).not.toBe(refreshToken)
    await expect(listOutlookCalendars(first.tokens.accessToken)).resolves.toHaveLength(3)
    await expect(refreshTokens({ credentials, refreshToken, now })).resolves.toEqual({
      kind: 'reconnect',
    })
  })
})

describe('reading', () => {
  it('lists calendars and refuses a dead token', async () => {
    const { accessToken } = await connect()
    const calendars = await listOutlookCalendars(accessToken)
    expect(calendars[0]).toMatchObject({ id: FAKE_OUTLOOK_PRIMARY.id, primary: true })
    await expect(listOutlookCalendars('dead')).rejects.toMatchObject({
      reason: 'InvalidAuthenticationToken',
      httpStatus: 401,
    })
  })

  it('reads a calendar the same way in a list, by UID, one by one and expanded', async () => {
    const { accessToken } = await connect()
    const now = new Date()
    const items = await listOutlookEvents(accessToken, { calendarId: team, now })
    const [oneOff, master, moved, deleted] = items
    expect(items).toHaveLength(4)
    expect(oneOff).toMatchObject({ id: FAKE_OUTLOOK_ONE_OFF.id })
    expect(mapGoogleRecurrence(master!, 'UTC')).toMatchObject({
      kind: 'series',
      series: { timeZone: 'Asia/Kolkata', startMinutes: 540 },
    })
    expect(moved).toMatchObject({
      status: 'confirmed',
      recurringEventId: FAKE_OUTLOOK_SERIES.id,
    })
    expect(deleted).toMatchObject({ status: 'cancelled' })

    const byUid = await listOutlookEventsByUid(accessToken, {
      calendarId: team,
      iCalUID: master!.iCalUID!,
    })
    expect(byUid).toEqual([master, moved, deleted])
    for (const item of items) {
      const eventId = item.id!
      await expect(getOutlookEvent(accessToken, { calendarId: team, eventId })).resolves.toEqual(
        item,
      )
    }

    const instances = await listOutlookInstances(accessToken, {
      calendarId: team,
      eventId: FAKE_OUTLOOK_SERIES.id,
      timeMin: now,
      timeMax: new Date(now.getTime() + 36 * DAY_MS),
    })
    const ids = instances.map(({ id }) => id)
    expect(ids).toContain(moved!.id)
    expect(ids).not.toContain(deleted!.id)
    const untouched = instances.find(({ id }) => id !== moved!.id)!
    await expect(
      getOutlookEvent(accessToken, { calendarId: team, eventId: untouched.id! }),
    ).resolves.toEqual(untouched)
  })

  it('asks about held items by id: there as listed, or gone', async () => {
    const { accessToken } = await connect()
    const now = new Date()
    const items = await listOutlookEvents(accessToken, { calendarId: team, now })
    const held = [FAKE_OUTLOOK_ONE_OFF.id, FAKE_OUTLOOK_SERIES.id, 'AAMkGone='].map((id) => ({
      id,
      etag: 'old',
    }))
    const confirmed = await confirmOutlookEvents(accessToken, { calendarId: team, now, held })
    expect(confirmed).toHaveLength(items.length + 1)
    expect(confirmed).toEqual(
      expect.arrayContaining([...items, { id: 'AAMkGone=', status: 'cancelled' }]),
    )
  })
})
