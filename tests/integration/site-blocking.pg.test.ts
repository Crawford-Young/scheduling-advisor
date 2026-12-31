import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Site blocking (#841, docs/agents/site-blocking.md) on a real Postgres: the
// rules a person keeps, the events the endpoint answers with, and the
// extension's token against both GET /api/site-blocking and /api/mcp. The
// limiters are answered here (their own unit tests cover them); the token
// service, the store and both endpoints are the real ones.

vi.mock('server-only', () => ({}))
vi.mock('next/server', () => ({ after: (task: () => Promise<unknown>) => void task() }))
vi.mock('@/server/oauth/limits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/oauth/limits')>()
  return Object.fromEntries(Object.keys(actual).map((name) => [name, async () => 'ok']))
})

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, oauthClients, oauthTokens, siteBlockRules, users } from '@/db/schema'
import {
  MAX_SITE_RULES,
  blockedSitesSchema,
  type BlockedSites,
  type SiteRule,
} from '@/lib/site-blocking'
import { handleMcp } from '@/server/mcp/endpoint'
import {
  BLOCKER_RESOURCE,
  BLOCKER_SCOPE,
  MCP_RESOURCE,
  OAUTH_SCOPES,
  type OAuthScope,
} from '@/server/oauth/config'
import { hashSecret, pkceChallengeOf, randomToken } from '@/server/oauth/crypto'
import {
  EXTENSION_CLIENT,
  EXTENSION_CLIENT_ID,
  EXTENSION_REDIRECT_URI,
} from '@/server/oauth/extension-client'
import {
  findClient,
  keepFirstPartyClient,
  listConnections,
  revokeConnection,
  upsertGrant,
} from '@/server/oauth/store'
import { handleToken } from '@/server/oauth/token-endpoint'
import { issueAuthorizationCode } from '@/server/oauth/tokens'
import { handleSiteBlocking } from '@/server/site-blocking/endpoint'
import {
  changeSiteRule,
  deleteSiteRule,
  insertSiteRule,
  listSeriesTitles,
  listSiteRules,
} from '@/server/site-blocking/store'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '1a000000-0000-4000-8000-00000000001a'
const OTHER = '1b000000-0000-4000-8000-00000000001b'
const LAPSED = '1c000000-0000-4000-8000-00000000001c'
const MCP_CLIENT = 'dcr_pg-blocking-client'
const MCP_REDIRECT = 'https://client.example.test/cb'
const ENDPOINT = BLOCKER_RESOURCE
const TOKEN_ENDPOINT = `${new URL(MCP_RESOURCE).origin}/api/oauth/token`
const MS_PER_HOUR = 60 * 60 * 1000
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403

interface Pair {
  readonly access_token: string
  readonly refresh_token: string
  readonly scope: string
}

function hours(count: number): Date {
  return new Date(Date.now() + count * MS_PER_HOUR)
}

function form(fields: Record<string, string>): Promise<Response> {
  return handleToken(
    new Request(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    }),
  )
}

interface ClientOf {
  readonly id: string
  readonly redirectUri: string
  readonly resource: string
  readonly scopes: readonly OAuthScope[]
}

const EXTENSION: ClientOf = {
  id: EXTENSION_CLIENT_ID,
  redirectUri: EXTENSION_REDIRECT_URI,
  resource: BLOCKER_RESOURCE,
  scopes: [BLOCKER_SCOPE],
}
const MCP: ClientOf = {
  id: MCP_CLIENT,
  redirectUri: MCP_REDIRECT,
  resource: MCP_RESOURCE,
  scopes: OAUTH_SCOPES,
}

/** A live pair for the user, through an approval's grant and code and the token endpoint. */
async function pairFor(userId: string, client: ClientOf = EXTENSION): Promise<Pair> {
  const grantId = await upsertGrant({
    userId,
    clientId: client.id,
    clientName: 'PG client',
    redirectHost: new URL(client.redirectUri).host,
    scopes: client.scopes,
  })
  const verifier = randomToken()
  const code = await issueAuthorizationCode({
    grantId,
    clientId: client.id,
    redirectUri: client.redirectUri,
    codeChallenge: pkceChallengeOf(verifier),
    resource: client.resource,
    scopes: client.scopes,
  })
  const answer = await form({
    grant_type: 'authorization_code',
    client_id: client.id,
    redirect_uri: client.redirectUri,
    code,
    code_verifier: verifier,
    resource: client.resource,
  })
  expect(answer.status).toBe(HTTP_OK)
  return (await answer.json()) as Pair
}

function refresh(pair: Pair, fields: Record<string, string>): Promise<Response> {
  return form({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, ...fields })
}

function read(token?: string): Promise<Response> {
  const headers = token === undefined ? undefined : { Authorization: `Bearer ${token}` }
  return handleSiteBlocking(new Request(ENDPOINT, { headers }))
}

function callMcp(token: string): Promise<Response> {
  return handleMcp(
    new Request(MCP_RESOURCE, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  )
}

async function answerFor(userId: string): Promise<BlockedSites> {
  const answer = await read((await pairFor(userId)).access_token)
  expect(answer.status).toBe(HTTP_OK)
  return blockedSitesSchema.parse(await answer.json())
}

async function added(userId: string, domain: string, titles: string[] = []): Promise<SiteRule> {
  const rule = await insertSiteRule(userId, domain, titles)
  if (typeof rule === 'string') throw new Error(rule)
  return rule
}

type NewEvent = Partial<typeof events.$inferInsert> & { readonly title: string }

async function plan(userId: string, ...rows: NewEvent[]): Promise<void> {
  await db
    .insert(events)
    .values(rows.map((row) => ({ userId, startAt: hours(1), endAt: hours(2), ...row })))
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-blocking-owner@example.test', plan: 'pro' },
    { id: OTHER, email: 'pg-blocking-other@example.test', plan: 'comped' },
    { id: LAPSED, email: 'pg-blocking-lapsed@example.test', plan: null },
  ])
  await db.insert(oauthClients).values({
    id: MCP_CLIENT,
    kind: 'dcr',
    clientName: 'PG client',
    redirectUris: [MCP_REDIRECT],
  })
  await keepFirstPartyClient(EXTENSION_CLIENT)
})

beforeEach(async () => {
  await db.delete(siteBlockRules)
  await db.delete(events)
})

describe('the rules a person keeps', () => {
  it('are added, listed by domain, changed and removed', async () => {
    const video = await added(OWNER, 'video.example', ['Lunch'])
    await added(OWNER, 'news.example')
    expect(await listSiteRules(OWNER)).toEqual([
      { id: expect.any(String), domain: 'news.example', titles: [] },
      { id: video.id, domain: 'video.example', titles: ['Lunch'] },
    ])
    const CHANGES = {
      site: 'clips.example',
      titles: { added: ['Gym', 'Walk'], removed: ['Lunch'] },
    }
    const changed = { id: video.id, domain: 'clips.example', titles: ['Gym', 'Walk'] }
    expect(await changeSiteRule(OWNER, video.id, CHANGES)).toEqual(changed)
    expect(await listSiteRules(OWNER)).toContainEqual(changed)
    await deleteSiteRule(OWNER, video.id)
    expect(await listSiteRules(OWNER)).toHaveLength(1)
  })

  it('hold a domain once for each person', async () => {
    const news = await added(OWNER, 'news.example')
    const video = await added(OWNER, 'video.example')
    expect(await insertSiteRule(OWNER, 'news.example', [])).toBe('duplicate')
    expect(await changeSiteRule(OWNER, video.id, { site: 'news.example' })).toBe('duplicate')
    expect(await changeSiteRule(OWNER, news.id, { site: 'news.example' })).toEqual(news)
    await added(OTHER, 'news.example')
  })

  it('stop at the cap, counted for each person', async () => {
    await db.insert(siteBlockRules).values(
      Array.from({ length: MAX_SITE_RULES }, (_, index) => ({
        userId: OWNER,
        domain: `site-${index}.example`,
      })),
    )
    expect(await insertSiteRule(OWNER, 'one-more.example', [])).toBe('cap')
    await added(OTHER, 'one-more.example')
  })

  it('are out of reach of another person', async () => {
    const rule = await added(OWNER, 'news.example', ['Lunch'])
    expect(await changeSiteRule(OTHER, rule.id, { site: 'taken.example' })).toBe('not_found')
    await deleteSiteRule(OTHER, rule.id)
    expect(await listSiteRules(OTHER)).toEqual([])
    expect(await listSiteRules(OWNER)).toEqual([rule])
  })

  it('are offered the titles of the person’s own series, each once', async () => {
    const series = { freq: 'weekly', startMinutes: 540, durationMin: 60 } as const
    await db.insert(eventSeries).values([
      { ...series, userId: OWNER, title: 'Walk' },
      { ...series, userId: OWNER, title: 'gym' },
      { ...series, userId: OWNER, title: 'Gym ' },
      { ...series, userId: OTHER, title: 'Choir' },
    ])
    const titles = await listSeriesTitles(OWNER)
    expect(titles.map((title) => title.trim().toLowerCase())).toEqual(['gym', 'walk'])
  })
})

describe('GET /api/site-blocking', () => {
  it('answers the rules and the matching windows, and no other key', async () => {
    await added(OWNER, 'video.example', ['lunch'])
    const [startAt, endAt] = [hours(3), hours(4)]
    await plan(OWNER, {
      title: ' Lunch ',
      startAt,
      endAt,
      description: 'private notes',
      location: 'somewhere',
      visibility: 'public',
    })
    const answer = await read((await pairFor(OWNER)).access_token)
    expect(await answer.json()).toEqual({
      rules: [{ domain: 'video.example', titles: ['lunch'] }],
      windows: [{ title: 'Lunch', start: startAt.toISOString(), end: endAt.toISOString() }],
    })
    expect(answer.headers.get('cache-control')).toContain('no-store')
  })

  it('leaves out a stored row that is no rule, and answers the rest', async () => {
    await added(OWNER, 'video.example', ['Lunch'])
    await db.insert(siteBlockRules).values([
      { userId: OWNER, domain: 'https://bad.example/a' },
      { userId: OWNER, domain: 'worse.example', unblockTitles: [7, ''] as unknown as string[] },
    ])
    const answer = await read((await pairFor(OWNER)).access_token)
    expect(answer.status).toBe(HTTP_OK)
    expect(await answer.json()).toEqual({
      rules: [{ domain: 'video.example', titles: ['Lunch'] }],
      windows: [],
    })
  })

  it('takes events that touch the next 24 hours, with their own start and end', async () => {
    await added(OWNER, 'video.example', ['Now', 'Later', 'Past', 'Next day', 'All day', 'Done'])
    const now = { startAt: hours(-1), endAt: hours(1) }
    const later = { startAt: hours(23), endAt: hours(26) }
    await plan(
      OWNER,
      { title: 'Now', ...now },
      { title: 'Later', ...later },
      { title: 'Past', startAt: hours(-3), endAt: hours(-2) },
      { title: 'Next day', startAt: hours(25), endAt: hours(26) },
      { title: 'All day', allDay: true },
      { title: 'Done', status: 'completed' },
      { title: 'Lunch with a friend' },
    )
    const { windows } = await answerFor(OWNER)
    expect(windows.map(({ title }) => title)).toEqual(['Now', 'Done', 'Later'])
    expect(windows[0]).toMatchObject({ start: now.startAt.toISOString() })
    expect(windows[2]).toMatchObject({ end: later.endAt.toISOString() })
  })

  it('drops the window of a deleted event, and follows a moved one', async () => {
    await added(OWNER, 'video.example', ['Lunch', 'Gym'])
    await plan(OWNER, { title: 'Lunch' }, { title: 'Gym' })
    await db.delete(events).where(eq(events.title, 'Lunch'))
    const moved = { startAt: hours(5), endAt: hours(6) }
    await db.update(events).set(moved).where(eq(events.title, 'Gym'))
    expect((await answerFor(OWNER)).windows).toEqual([
      { title: 'Gym', start: moved.startAt.toISOString(), end: moved.endAt.toISOString() },
    ])
  })

  it('never answers with another person’s sites or events', async () => {
    await added(OWNER, 'video.example', ['Lunch'])
    await added(OTHER, 'theirs.example', ['Lunch', 'Choir'])
    await plan(OTHER, { title: 'Lunch', visibility: 'public' }, { title: 'Choir' })
    expect(await answerFor(OWNER)).toEqual({
      rules: [{ domain: 'video.example', titles: ['Lunch'] }],
      windows: [],
    })
  })

  it('answers nothing without a live extension token', async () => {
    await added(OWNER, 'video.example')
    const { access_token: token } = await pairFor(OWNER)
    const mcp = await pairFor(OWNER, MCP)
    expect((await read(token)).status).toBe(HTTP_OK)
    for (const other of [undefined, 'cyb_at_unknown', mcp.access_token, mcp.refresh_token]) {
      const answer = await read(other)
      expect(answer.status).toBe(HTTP_UNAUTHORIZED)
      expect(await answer.text()).toBe('')
    }
    await db
      .update(oauthTokens)
      .set({ expiresAt: hours(-1) })
      .where(eq(oauthTokens.tokenHash, hashSecret(token)))
    expect((await read(token)).status).toBe(HTTP_UNAUTHORIZED)
  })

  it('answers nothing on a plan that has ended', async () => {
    await added(LAPSED, 'video.example')
    const pair = await db
      .update(users)
      .set({ plan: 'pro' })
      .where(eq(users.id, LAPSED))
      .then(() => pairFor(LAPSED))
    await db.update(users).set({ plan: null }).where(eq(users.id, LAPSED))
    const answer = await read(pair.access_token)
    expect(answer.status).toBe(HTTP_FORBIDDEN)
    expect(await answer.json()).toEqual({ error: 'plan_inactive' })
  })
})

describe('the extension’s grant and the calendar ones', () => {
  it('keep to their own endpoint', async () => {
    const blocker = await pairFor(OWNER)
    const mcp = await pairFor(OWNER, MCP)
    expect(blocker.scope).toBe(BLOCKER_SCOPE)
    expect(mcp.scope.split(' ')).not.toContain(BLOCKER_SCOPE)
    expect((await callMcp(mcp.access_token)).status).toBe(HTTP_OK)
    const refused = await callMcp(blocker.access_token)
    expect(refused.status).toBe(HTTP_UNAUTHORIZED)
    expect(await refused.text()).not.toContain('get_')
  })

  it('refresh to the same access, and to nothing wider', async () => {
    const pair = await pairFor(OWNER)
    const id = { client_id: EXTENSION_CLIENT_ID }
    for (const [fields, error] of [
      [{ ...id, scope: 'cybond.read' }, 'invalid_scope'],
      [{ ...id, scope: `${BLOCKER_SCOPE} cybond.read` }, 'invalid_scope'],
      [{ ...id, resource: MCP_RESOURCE }, 'invalid_target'],
    ] as const) {
      const refused = await refresh(pair, fields)
      expect(refused.status).toBe(HTTP_BAD_REQUEST)
      expect(await refused.json()).toMatchObject({ error })
    }
    const renewed = (await (await refresh(pair, id)).json()) as Pair
    expect(renewed.scope).toBe(BLOCKER_SCOPE)
    expect((await read(renewed.access_token)).status).toBe(HTTP_OK)
    expect((await callMcp(renewed.access_token)).status).toBe(HTTP_UNAUTHORIZED)
  })

  it('cannot be refreshed by the other client', async () => {
    const asMcp = await refresh(await pairFor(OWNER), { client_id: MCP_CLIENT })
    expect(await asMcp.json()).toMatchObject({ error: 'invalid_grant' })
    const asExtension = await refresh(await pairFor(OWNER, MCP), { client_id: EXTENSION_CLIENT_ID })
    expect(await asExtension.json()).toMatchObject({ error: 'invalid_grant' })
  })

  it('show in Connected apps, where revoking ends the token at once', async () => {
    const pair = await pairFor(OTHER)
    const connection = (await listConnections(OTHER)).find(({ scopes }) =>
      (scopes as readonly OAuthScope[]).includes(BLOCKER_SCOPE),
    )!
    expect(await revokeConnection(OWNER, connection.grantId)).toBe(false)
    expect((await read(pair.access_token)).status).toBe(HTTP_OK)
    expect(await revokeConnection(OTHER, connection.grantId)).toBe(true)
    expect((await read(pair.access_token)).status).toBe(HTTP_UNAUTHORIZED)
    const renewed = await refresh(pair, { client_id: EXTENSION_CLIENT_ID })
    expect(await renewed.json()).toMatchObject({ error: 'invalid_grant' })
  })

  it('answers for the extension from code, whatever its stored row says', async () => {
    await db
      .update(oauthClients)
      .set({ redirectUris: ['https://elsewhere.example/cb'] })
      .where(eq(oauthClients.id, EXTENSION_CLIENT_ID))
    const { resolveClient } = await import('@/server/oauth/clients')
    expect((await findClient(EXTENSION_CLIENT_ID))?.redirectUris).not.toEqual([
      EXTENSION_REDIRECT_URI,
    ])
    expect(await resolveClient(EXTENSION_CLIENT_ID, '203.0.113.7')).toMatchObject({
      redirectUris: [EXTENSION_REDIRECT_URI],
    })
  })
})
