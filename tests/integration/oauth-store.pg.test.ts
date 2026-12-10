import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The OAuth store's statements (src/server/oauth/store.ts, cybond-specs#37)
// on a real Postgres, through the app's own neon-http client and the e2e Neon
// shim, driven mostly through the token service on top of them (tokens.ts).
// neon-http has no transactions, so every store function is ONE statement;
// these cases show what that statement guarantees when it races another, when
// a row changed between the service's read and its write (`justBefore`), and
// when the insert half of a data-modifying CTE fails. Each case reads the rows
// back: a refusal must leave them as they were.

vi.mock('server-only', () => ({}))
// The refresh token the service mints, stubbable once: the atomicity case
// plants its hash first so the rotate statement's insert hits the unique index.
vi.mock('@/server/oauth/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/oauth/crypto')>()
  return { ...actual, mintRefreshToken: vi.fn(actual.mintRefreshToken) }
})

import { randomUUID } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db } from '@/db'
import { mcpAuditLog, oauthClients, oauthCodes, oauthGrants, oauthTokens, users } from '@/db/schema'
import type { McpScope } from '@/server/mcp/actor'
import { hashSecret, mintRefreshToken, pkceChallengeOf, randomToken } from '@/server/oauth/crypto'
import {
  AUDIT_RETENTION_SECONDS,
  CODE_RETENTION_SECONDS,
  CONNECTION_ACTIVITY_LIMIT,
  GRANT_TOUCH_INTERVAL_SECONDS,
  REVOKED_GRANT_RETENTION_SECONDS,
  TOKEN_RETENTION_SECONDS,
  UNUSED_CLIENT_SECONDS,
  STALE_CIMD_CLIENT_SECONDS,
  findAccessToken,
  listConnections,
  revokeConnection,
  sweep,
  touchGrant,
  upsertGrant,
} from '@/server/oauth/store'
import {
  exchangeCode,
  issueAuthorizationCode,
  refreshTokens,
  revokeToken,
  verifyAccessToken,
  type IssuedTokens,
  type TokenResult,
} from '@/server/oauth/tokens'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '1a000000-0000-4000-8000-00000000001a'
const OTHER = '1b000000-0000-4000-8000-00000000001b'
const LAPSED = '1c000000-0000-4000-8000-00000000001c'
const DCR_CLIENT = 'dcr_pg-store-client'
const SECOND_CLIENT = 'dcr_pg-store-second'
const REDIRECT_URI = 'https://client.example.test/cb'
const REDIRECT_HOST = 'client.example.test'
const RESOURCE = 'https://cybond.example.test/api/mcp'
const OTHER_RESOURCE = 'https://elsewhere.example.test/api/mcp'
const EVERY_SCOPE: readonly McpScope[] = ['cybond.read', 'cybond.write', 'cybond.checkins']
const READ_ONLY: readonly McpScope[] = ['cybond.read']
const PAIR = 2
const CONCURRENT_APPROVALS = 5
const UNIQUE_VIOLATION = '23505'
const MS_PER_SECOND = 1_000
/** Each side of a retention boundary is this far from it. */
const MARGIN_SECONDS = 60
const FAR_FUTURE_SECONDS = 30 * 86_400

/** How redeemCode's one statement begins (the spend-and-issue CTE). */
const REDEEM_STATEMENT = 'WITH spent AS'

const INVALID_GRANT: TokenResult = { ok: false, error: 'invalid_grant' }

type TokenRow = typeof oauthTokens.$inferSelect
type NewToken = typeof oauthTokens.$inferInsert

/** The fetch every statement leaves through: the Neon driver's, sent on to the shim. */
const send = globalThis.fetch

/** The SQL of a request the Neon driver is about to send, without its leading indent. */
function sqlOf(init: RequestInit | undefined): string {
  if (typeof init?.body !== 'string') return ''
  const body = JSON.parse(init.body) as { query?: unknown }
  return typeof body.query === 'string' ? body.query.trimStart() : ''
}

/**
 * Plays a race (neon-http has no transactions): `change` runs once, after
 * every read in front of the write has answered and just before the first
 * statement that begins with `statement` is sent. That statement then reaches
 * Postgres exactly as the store built it. Answers whether the change ran.
 */
function justBefore(statement: string, change: () => Promise<unknown>): () => boolean {
  let ran = false
  globalThis.fetch = async (input, init) => {
    if (sqlOf(init).startsWith(statement)) {
      // Back to the plain fetch first: the change's own statements pass through.
      globalThis.fetch = send
      await change()
      ran = true
    }
    return send(input, init)
  }
  return () => ran
}

/**
 * Makes a race real: holds every statement that begins with `statement` until
 * `count` of them are waiting, then sends them all at once. So each caller's
 * read has answered before any of them writes, and the writes meet in
 * Postgres together (the shim runs each request on its own pooled connection).
 * Answers how many were sent.
 */
function heldUntil(statement: string, count: number): () => number {
  let waiting: (() => void)[] = []
  let sent = 0
  globalThis.fetch = async (input, init) => {
    if (sqlOf(init).startsWith(statement)) {
      await new Promise<void>((release) => {
        waiting.push(release)
        if (waiting.length === count) {
          for (const go of waiting) go()
          waiting = []
        }
      })
      sent += 1
    }
    return send(input, init)
  }
  return () => sent
}

afterEach(() => {
  globalThis.fetch = send
  vi.mocked(mintRefreshToken).mockClear()
})

function secondsFromNow(seconds: number): Date {
  return new Date(Date.now() + seconds * MS_PER_SECOND)
}

function secondsAgo(seconds: number): Date {
  return secondsFromNow(-seconds)
}

interface IssuedCode {
  readonly code: string
  readonly verifier: string
  readonly grantId: string
}

async function grantFor(
  userId: string = OWNER,
  clientId: string = DCR_CLIENT,
  scopes: readonly McpScope[] = EVERY_SCOPE,
): Promise<string> {
  return upsertGrant({
    userId,
    clientId,
    clientName: 'PG client',
    redirectHost: REDIRECT_HOST,
    scopes,
  })
}

/** A fresh code under the user's live grant, as the consent action issues it. */
async function codeFor(
  userId: string = OWNER,
  scopes: readonly McpScope[] = EVERY_SCOPE,
): Promise<IssuedCode> {
  const grantId = await grantFor(userId)
  const verifier = randomToken()
  const code = await issueAuthorizationCode({
    grantId,
    clientId: DCR_CLIENT,
    redirectUri: REDIRECT_URI,
    codeChallenge: pkceChallengeOf(verifier),
    resource: RESOURCE,
    scopes,
  })
  return { code, verifier, grantId }
}

function exchange(issued: IssuedCode, verifier: string = issued.verifier): Promise<TokenResult> {
  return exchangeCode({
    code: issued.code,
    codeVerifier: verifier,
    clientId: DCR_CLIENT,
    redirectUri: REDIRECT_URI,
    resource: RESOURCE,
  })
}

function tokensOf(result: TokenResult): IssuedTokens {
  if (!result.ok) throw new Error(`expected tokens, got ${result.error}`)
  return result.tokens
}

/** A live pair for the user, through a full code exchange. */
async function pairFor(
  userId: string = OWNER,
  scopes: readonly McpScope[] = EVERY_SCOPE,
): Promise<IssuedTokens> {
  return tokensOf(await exchange(await codeFor(userId, scopes)))
}

function refresh(
  refreshToken: string,
  scopes: readonly McpScope[] | null = null,
): Promise<TokenResult> {
  return refreshTokens({ refreshToken, clientId: DCR_CLIENT, scopes, resource: RESOURCE })
}

async function codeRow(code: string): Promise<typeof oauthCodes.$inferSelect> {
  const [row] = await db
    .select()
    .from(oauthCodes)
    .where(eq(oauthCodes.codeHash, hashSecret(code)))
  return row!
}

async function familyOfCode(code: string): Promise<TokenRow[]> {
  const { familyId } = await codeRow(code)
  return db.select().from(oauthTokens).where(eq(oauthTokens.familyId, familyId))
}

async function tokenRow(secret: string): Promise<TokenRow> {
  const [row] = await db
    .select()
    .from(oauthTokens)
    .where(eq(oauthTokens.tokenHash, hashSecret(secret)))
  return row!
}

async function familyOf(secret: string): Promise<TokenRow[]> {
  const { familyId } = await tokenRow(secret)
  return db.select().from(oauthTokens).where(eq(oauthTokens.familyId, familyId))
}

async function liveGrantsOf(userId: string, clientId: string): Promise<string[]> {
  const rows = await db
    .select({ id: oauthGrants.id })
    .from(oauthGrants)
    .where(
      and(
        eq(oauthGrants.userId, userId),
        eq(oauthGrants.clientId, clientId),
        isNull(oauthGrants.revokedAt),
      ),
    )
  return rows.map((row) => row.id)
}

async function grantRow(grantId: string): Promise<typeof oauthGrants.$inferSelect> {
  const [row] = await db.select().from(oauthGrants).where(eq(oauthGrants.id, grantId))
  return row!
}

/** The SQLSTATE a call failed with, wherever the driver put it. */
async function sqlStateOf(call: Promise<unknown>): Promise<string | undefined> {
  try {
    await call
  } catch (error) {
    let current: unknown = error
    while (current && typeof current === 'object') {
      const code = (current as { code?: unknown }).code
      if (typeof code === 'string') return code
      current = (current as { cause?: unknown }).cause
    }
    throw error
  }
  return undefined
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-store-owner@example.test', plan: 'pro' },
    { id: OTHER, email: 'pg-store-other@example.test', plan: 'comped' },
    { id: LAPSED, email: 'pg-store-lapsed@example.test', plan: 'pro' },
  ])
  await db.insert(oauthClients).values(
    [DCR_CLIENT, SECOND_CLIENT].map((id) => ({
      id,
      kind: 'dcr' as const,
      clientName: 'PG client',
      redirectUris: [REDIRECT_URI],
    })),
  )
})

describe('code redeem', () => {
  it('issues one live pair, bound to the code family, the grant and the resource', async () => {
    const issued = await codeFor()
    const tokens = tokensOf(await exchange(issued))
    const family = await familyOfCode(issued.code)
    expect(family.map((row) => row.kind).sort()).toEqual(['access', 'refresh'])
    expect(family.every((row) => row.revokedAt === null && row.grantId === issued.grantId)).toBe(
      true,
    )
    expect(new Set(family.map((row) => row.familyExpiresAt.getTime())).size).toBe(1)
    expect((await codeRow(issued.code)).usedAt).not.toBeNull()
    const verified = await verifyAccessToken(tokens.accessToken, RESOURCE)
    expect(verified).toMatchObject({ userId: OWNER, grantId: issued.grantId, plan: 'pro' })
  })

  it('two concurrent exchanges of one code: one pair is ever inserted, and the loser revokes it', async () => {
    const issued = await codeFor()
    const sent = heldUntil(REDEEM_STATEMENT, PAIR)
    const results = await Promise.all([exchange(issued), exchange(issued)])
    expect(sent()).toBe(PAIR)
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results).toContainEqual(INVALID_GRANT)
    const family = await familyOfCode(issued.code)
    expect(family).toHaveLength(PAIR)
    expect(family.map((row) => row.revokedReason)).toEqual(['code_replay', 'code_replay'])
  })

  it('a replay landing between the read and the redeem statement leaves no live pair', async () => {
    const issued = await codeFor()
    let raced: TokenResult | undefined
    const ran = justBefore(REDEEM_STATEMENT, async () => {
      raced = await exchange(issued)
    })
    expect(await exchange(issued)).toEqual(INVALID_GRANT)
    expect(ran()).toBe(true)
    // The racing exchange won the code; the late redeem saw it spent and revoked its family.
    expect(raced?.ok).toBe(true)
    const family = await familyOfCode(issued.code)
    expect(family).toHaveLength(PAIR)
    expect(family.every((row) => row.revokedReason === 'code_replay')).toBe(true)
    expect(await verifyAccessToken(tokensOf(raced!).accessToken, RESOURCE)).toBeNull()
  })

  it('a replay of a used code revokes the family minted from it', async () => {
    const issued = await codeFor()
    const tokens = tokensOf(await exchange(issued))
    expect(await exchange(issued)).toEqual(INVALID_GRANT)
    const family = await familyOfCode(issued.code)
    expect(family.map((row) => row.revokedReason)).toEqual(['code_replay', 'code_replay'])
    expect(await verifyAccessToken(tokens.accessToken, RESOURCE)).toBeNull()
    expect(await refresh(tokens.refreshToken)).toEqual(INVALID_GRANT)
  })

  it('an expired code issues nothing and is not spent', async () => {
    const issued = await codeFor()
    await db
      .update(oauthCodes)
      .set({ expiresAt: secondsAgo(1) })
      .where(eq(oauthCodes.codeHash, hashSecret(issued.code)))
    expect(await exchange(issued)).toEqual(INVALID_GRANT)
    expect(await familyOfCode(issued.code)).toEqual([])
    expect((await codeRow(issued.code)).usedAt).toBeNull()
  })

  it('a wrong verifier spends the code, so the right one cannot follow', async () => {
    const issued = await codeFor()
    expect(await exchange(issued, randomToken())).toEqual(INVALID_GRANT)
    expect((await codeRow(issued.code)).usedAt).not.toBeNull()
    expect(await exchange(issued)).toEqual(INVALID_GRANT)
    expect(await familyOfCode(issued.code)).toEqual([])
  })
})

describe('refresh', () => {
  it('rotates: the old token is dead (rotated, replaced_by the new one), the new pair live', async () => {
    const first = await pairFor()
    const before = await tokenRow(first.refreshToken)
    const next = tokensOf(await refresh(first.refreshToken))
    const old = await tokenRow(first.refreshToken)
    const successor = await tokenRow(next.refreshToken)
    expect(old).toMatchObject({ revokedReason: 'rotated', replacedBy: successor.id })
    expect(old.revokedAt).not.toBeNull()
    expect(successor).toMatchObject({
      revokedAt: null,
      familyId: before.familyId,
      familyExpiresAt: before.familyExpiresAt,
      grantId: before.grantId,
    })
    expect(await verifyAccessToken(next.accessToken, RESOURCE)).toMatchObject({ userId: OWNER })
    // The first access token is not revoked by a rotation; it lives out its 30 minutes.
    expect(await verifyAccessToken(first.accessToken, RESOURCE)).not.toBeNull()
  })

  it('narrows the scopes when asked, never widens them', async () => {
    const first = await pairFor()
    const next = tokensOf(await refresh(first.refreshToken, READ_ONLY))
    expect(next.scopes).toEqual(READ_ONLY)
    expect((await tokenRow(next.refreshToken)).scopes).toEqual(READ_ONLY)
  })

  it('a reuse of a rotated token revokes the whole family', async () => {
    const first = await pairFor()
    const next = tokensOf(await refresh(first.refreshToken))
    expect(await refresh(first.refreshToken)).toEqual(INVALID_GRANT)
    const family = await familyOf(first.refreshToken)
    expect(family).toHaveLength(PAIR * PAIR)
    expect(family.every((row) => row.revokedAt !== null)).toBe(true)
    expect((await tokenRow(first.refreshToken)).revokedReason).toBe('rotated')
    expect((await tokenRow(next.refreshToken)).revokedReason).toBe('reuse')
    expect((await tokenRow(next.accessToken)).revokedReason).toBe('reuse')
    expect(await refresh(next.refreshToken)).toEqual(INVALID_GRANT)
  })

  it('an idle-expired refresh token is refused and left as it was', async () => {
    const first = await pairFor()
    await db
      .update(oauthTokens)
      .set({ expiresAt: secondsAgo(1) })
      .where(eq(oauthTokens.tokenHash, hashSecret(first.refreshToken)))
    const before = await familyOf(first.refreshToken)
    expect(await refresh(first.refreshToken)).toEqual(INVALID_GRANT)
    expect(await familyOf(first.refreshToken)).toEqual(before)
  })

  it('a refresh token past its family cap is refused and left as it was', async () => {
    const first = await pairFor()
    await db
      .update(oauthTokens)
      .set({ familyExpiresAt: secondsAgo(1) })
      .where(eq(oauthTokens.tokenHash, hashSecret(first.refreshToken)))
    const before = await familyOf(first.refreshToken)
    expect(await refresh(first.refreshToken)).toEqual(INVALID_GRANT)
    expect(await familyOf(first.refreshToken)).toEqual(before)
  })

  it('a widened scope is refused and does not spend the token', async () => {
    const first = await pairFor(OWNER, READ_ONLY)
    expect(await refresh(first.refreshToken, EVERY_SCOPE)).toEqual({
      ok: false,
      error: 'invalid_scope',
    })
    expect((await tokenRow(first.refreshToken)).revokedAt).toBeNull()
    expect(await familyOf(first.refreshToken)).toHaveLength(PAIR)
    expect((await refresh(first.refreshToken)).ok).toBe(true)
  })

  it('a lapsed plan answers plan_inactive and does not spend the token', async () => {
    const first = await pairFor(LAPSED)
    await db.update(users).set({ plan: null }).where(eq(users.id, LAPSED))
    try {
      expect(await refresh(first.refreshToken)).toEqual({ ok: false, error: 'plan_inactive' })
      expect((await tokenRow(first.refreshToken)).revokedAt).toBeNull()
      expect(await familyOf(first.refreshToken)).toHaveLength(PAIR)
    } finally {
      await db.update(users).set({ plan: 'pro' }).where(eq(users.id, LAPSED))
    }
    expect((await refresh(first.refreshToken)).ok).toBe(true)
  })

  // The design text said "old dead, no live token" for a failed insert. One
  // statement gives both or neither: the failed insert rolls the rotation back
  // with it, so the old token stays live and can still be used.
  it('a failed insert rolls the rotation back: the old token unchanged and no row added', async () => {
    const first = await pairFor()
    const before = await familyOf(first.refreshToken)
    const planted = mintRefreshToken()
    const plantedHash = hashSecret(planted)
    const grantId = before[0]!.grantId
    const plantedRow: NewToken = {
      id: randomUUID(),
      tokenHash: plantedHash,
      kind: 'refresh',
      grantId,
      userId: OWNER,
      clientId: DCR_CLIENT,
      familyId: randomUUID(),
      scopes: EVERY_SCOPE,
      resource: RESOURCE,
      expiresAt: secondsFromNow(FAR_FUTURE_SECONDS),
      familyExpiresAt: secondsFromNow(FAR_FUTURE_SECONDS),
    }
    await db.insert(oauthTokens).values(plantedRow)
    vi.mocked(mintRefreshToken).mockReturnValueOnce(planted)
    expect(await sqlStateOf(refresh(first.refreshToken))).toBe(UNIQUE_VIOLATION)
    expect(await familyOf(first.refreshToken)).toEqual(before)
    const [count] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(oauthTokens)
      .where(eq(oauthTokens.tokenHash, plantedHash))
    expect(count!.n).toBe(1)
    expect((await refresh(first.refreshToken)).ok).toBe(true)
  })
})

describe('grant upsert', () => {
  it('concurrent approvals end in one live grant', async () => {
    const ids = await Promise.all(
      Array.from({ length: CONCURRENT_APPROVALS }, () => grantFor(OTHER, SECOND_CLIENT)),
    )
    expect(new Set(ids).size).toBe(1)
    expect(await liveGrantsOf(OTHER, SECOND_CLIENT)).toEqual([ids[0]])
  })

  it('a narrowing re-consent kills the write-scope family; a widening one leaves it live', async () => {
    const tokens = await pairFor(OWNER, EVERY_SCOPE)
    const grantId = await grantFor(OWNER, DCR_CLIENT, EVERY_SCOPE)
    expect((await verifyAccessToken(tokens.accessToken, RESOURCE))?.scopes).toEqual(EVERY_SCOPE)

    expect(await grantFor(OWNER, DCR_CLIENT, READ_ONLY)).toBe(grantId)
    expect(await verifyAccessToken(tokens.accessToken, RESOURCE)).toBeNull()
    for (const row of await familyOf(tokens.refreshToken)) {
      expect(row.revokedReason).toBe('user_revoked')
    }
    expect(await refresh(tokens.refreshToken)).toEqual(INVALID_GRANT)

    const narrow = await pairFor(OWNER, READ_ONLY)
    await grantFor(OWNER, DCR_CLIENT, EVERY_SCOPE)
    expect((await verifyAccessToken(narrow.accessToken, RESOURCE))?.scopes).toEqual(READ_ONLY)
  })

  it("a token row wider than its grant's scopes reads as the intersection", async () => {
    const tokens = await pairFor(OWNER, EVERY_SCOPE)
    const { grantId } = await tokenRow(tokens.accessToken)
    // Narrowed behind the store's back: defence in depth if a family outlives a narrowing.
    await db.update(oauthGrants).set({ scopes: READ_ONLY }).where(eq(oauthGrants.id, grantId))
    expect((await verifyAccessToken(tokens.accessToken, RESOURCE))?.scopes).toEqual(READ_ONLY)
    const rotated = tokensOf(await refresh(tokens.refreshToken))
    expect(rotated.scopes).toEqual(READ_ONLY)
    await db.update(oauthGrants).set({ scopes: EVERY_SCOPE }).where(eq(oauthGrants.id, grantId))
  })

  it('a reconnect after a revoke makes a new grant and leaves the old one revoked', async () => {
    const first = await grantFor(OTHER, SECOND_CLIENT, READ_ONLY)
    expect(await revokeConnection(OTHER, first)).toBe(true)
    const second = await grantFor(OTHER, SECOND_CLIENT, READ_ONLY)
    expect(second).not.toBe(first)
    expect((await grantRow(first)).revokedAt).not.toBeNull()
    expect(await liveGrantsOf(OTHER, SECOND_CLIENT)).toEqual([second])
  })
})

describe('the access token verifier', () => {
  it('answers a live access token with its user, grant, client name, scopes and plan', async () => {
    const tokens = await pairFor()
    expect(await verifyAccessToken(tokens.accessToken, RESOURCE)).toMatchObject({
      userId: OWNER,
      clientId: DCR_CLIENT,
      clientName: 'PG client',
      scopes: EVERY_SCOPE,
      plan: 'pro',
      timeZone: 'UTC',
    })
  })

  it('a revoked token is null', async () => {
    const tokens = await pairFor()
    await revokeToken(tokens.accessToken, DCR_CLIENT)
    expect(await verifyAccessToken(tokens.accessToken, RESOURCE)).toBeNull()
  })

  it('a token under a revoked grant is null', async () => {
    const tokens = await pairFor(OTHER)
    const { grantId } = await tokenRow(tokens.accessToken)
    // Only the grant: the tokens under it stay unrevoked, so the join is what refuses.
    await db.update(oauthGrants).set({ revokedAt: new Date() }).where(eq(oauthGrants.id, grantId))
    expect((await tokenRow(tokens.accessToken)).revokedAt).toBeNull()
    expect(await verifyAccessToken(tokens.accessToken, RESOURCE)).toBeNull()
  })

  it('a refresh token is null, with or without the prefix check in front', async () => {
    const tokens = await pairFor()
    expect(await verifyAccessToken(tokens.refreshToken, RESOURCE)).toBeNull()
    expect(await findAccessToken(hashSecret(tokens.refreshToken), RESOURCE)).toBeNull()
  })

  it('a token for another resource is null', async () => {
    const tokens = await pairFor()
    expect(await verifyAccessToken(tokens.accessToken, OTHER_RESOURCE)).toBeNull()
  })

  // Rotated just before the 90-day cap, an access token's own expiry lies past it.
  it('an unexpired access token past its family cap is null', async () => {
    const tokens = await pairFor()
    await db
      .update(oauthTokens)
      .set({ familyExpiresAt: secondsAgo(1) })
      .where(eq(oauthTokens.tokenHash, hashSecret(tokens.accessToken)))
    expect((await tokenRow(tokens.accessToken)).expiresAt.getTime()).toBeGreaterThan(Date.now())
    expect(await verifyAccessToken(tokens.accessToken, RESOURCE)).toBeNull()
  })

  it('an access token near its family cap expires at the cap, never after it', async () => {
    const tokens = await pairFor()
    const cap = secondsFromNow(MARGIN_SECONDS)
    await db
      .update(oauthTokens)
      .set({ familyExpiresAt: cap })
      .where(eq(oauthTokens.tokenHash, hashSecret(tokens.accessToken)))
    const record = await verifyAccessToken(tokens.accessToken, RESOURCE)
    expect(record?.expiresAt.getTime()).toBe(cap.getTime())
  })

  // Not null by design (spec section 8): a lapsed plan still authenticates, and
  // the actor's planActive=false makes every tools/call answer the plan notice.
  it('a lapsed plan authenticates with plan null, for the route to refuse the calls', async () => {
    const tokens = await pairFor(LAPSED)
    await db.update(users).set({ plan: null }).where(eq(users.id, LAPSED))
    try {
      expect(await verifyAccessToken(tokens.accessToken, RESOURCE)).toMatchObject({
        userId: LAPSED,
        plan: null,
      })
    } finally {
      await db.update(users).set({ plan: 'pro' }).where(eq(users.id, LAPSED))
    }
  })

  it("another user's token answers that user and grant, never the owner's", async () => {
    const own = await pairFor()
    const theirs = await pairFor(OTHER)
    const theirGrant = (await tokenRow(theirs.accessToken)).grantId
    expect(await verifyAccessToken(theirs.accessToken, RESOURCE)).toMatchObject({
      userId: OTHER,
      grantId: theirGrant,
      plan: 'comped',
    })
    expect(await verifyAccessToken(own.accessToken, RESOURCE)).toMatchObject({ userId: OWNER })
  })

  it("a token row whose user differs from its grant's user is null", async () => {
    const grantId = await grantFor(OWNER)
    const access = `cyb_at_${randomToken()}`
    await db.insert(oauthTokens).values({
      id: randomUUID(),
      tokenHash: hashSecret(access),
      kind: 'access',
      grantId,
      userId: OTHER,
      clientId: DCR_CLIENT,
      familyId: randomUUID(),
      scopes: EVERY_SCOPE,
      resource: RESOURCE,
      expiresAt: secondsFromNow(MARGIN_SECONDS),
      familyExpiresAt: secondsFromNow(FAR_FUTURE_SECONDS),
    })
    expect(await verifyAccessToken(access, RESOURCE)).toBeNull()
  })
})

describe('revokeConnection', () => {
  it("another user's grant answers false and is left untouched, its tokens too", async () => {
    const tokens = await pairFor(OTHER)
    const { grantId } = await tokenRow(tokens.accessToken)
    const before = await familyOf(tokens.accessToken)
    expect(await revokeConnection(OWNER, grantId)).toBe(false)
    expect((await grantRow(grantId)).revokedAt).toBeNull()
    expect(await familyOf(tokens.accessToken)).toEqual(before)
    expect(await verifyAccessToken(tokens.accessToken, RESOURCE)).not.toBeNull()
  })

  it('an id that is not a uuid answers false without a query', async () => {
    expect(await revokeConnection(OWNER, 'not-a-uuid')).toBe(false)
  })

  it('the own grant: the grant and its live tokens are revoked, a rotated one keeps its reason', async () => {
    const first = await pairFor()
    const next = tokensOf(await refresh(first.refreshToken))
    const { grantId } = await tokenRow(next.accessToken)
    expect(await revokeConnection(OWNER, grantId)).toBe(true)
    expect((await grantRow(grantId)).revokedAt).not.toBeNull()
    const reasons = Object.fromEntries(
      await Promise.all(
        [first.refreshToken, first.accessToken, next.refreshToken, next.accessToken].map(
          async (secret) => [secret, (await tokenRow(secret)).revokedReason] as const,
        ),
      ),
    )
    expect(reasons).toEqual({
      [first.refreshToken]: 'rotated',
      [first.accessToken]: 'user_revoked',
      [next.refreshToken]: 'user_revoked',
      [next.accessToken]: 'user_revoked',
    })
    expect(await revokeConnection(OWNER, grantId)).toBe(false)
  })
})

describe('RFC 7009 revoke', () => {
  it.each(['access', 'refresh'] as const)(
    'the %s token kills both tokens of its family',
    async (kind) => {
      const tokens = await pairFor()
      await revokeToken(kind === 'access' ? tokens.accessToken : tokens.refreshToken, DCR_CLIENT)
      const family = await familyOf(tokens.accessToken)
      expect(family.map((row) => row.revokedReason)).toEqual(['client_revoked', 'client_revoked'])
      expect(await refresh(tokens.refreshToken)).toEqual(INVALID_GRANT)
      // The grant stays: the user ends the connection in Settings.
      expect((await grantRow(family[0]!.grantId)).revokedAt).toBeNull()
    },
  )

  it('an unknown token, or one presented by another client, changes nothing', async () => {
    const tokens = await pairFor()
    const before = await familyOf(tokens.accessToken)
    const [revokedBefore] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(oauthTokens)
      .where(sql`${oauthTokens.revokedAt} IS NOT NULL`)
    await revokeToken(`cyb_at_${randomToken()}`, DCR_CLIENT)
    await revokeToken(tokens.accessToken, SECOND_CLIENT)
    const [revokedAfter] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(oauthTokens)
      .where(sql`${oauthTokens.revokedAt} IS NOT NULL`)
    expect(revokedAfter!.n).toBe(revokedBefore!.n)
    expect(await familyOf(tokens.accessToken)).toEqual(before)
  })
})

describe('touchGrant', () => {
  const TOUCH_CLIENTS = ['never', 'recent', 'stale', 'revoked'].map(
    (name) => `dcr_pg-touch-${name}`,
  )

  beforeAll(async () => {
    await db.insert(oauthClients).values(
      TOUCH_CLIENTS.map((id) => ({
        id,
        kind: 'dcr' as const,
        clientName: 'PG client',
        redirectUris: [REDIRECT_URI],
      })),
    )
  })

  /** A grant of its own client, so each case's live grant is the only one. */
  async function touchable(
    clientId: string,
    lastUsedAt: Date | null,
    revokedAt: Date | null = null,
  ): Promise<string> {
    const [row] = await db
      .insert(oauthGrants)
      .values({
        userId: OWNER,
        clientId,
        clientNameSnapshot: 'PG client',
        redirectHost: REDIRECT_HOST,
        scopes: EVERY_SCOPE,
        lastUsedAt,
        revokedAt,
      })
      .returning({ id: oauthGrants.id })
    return row!.id
  }

  it('a grant never used is stamped now', async () => {
    const grantId = await touchable(TOUCH_CLIENTS[0]!, null)
    const before = secondsAgo(MARGIN_SECONDS)
    expect(await touchGrant(grantId)).toBe(true)
    expect((await grantRow(grantId)).lastUsedAt!.getTime()).toBeGreaterThan(before.getTime())
  })

  it('a stamp inside the interval is left as it was', async () => {
    const stamp = secondsAgo(GRANT_TOUCH_INTERVAL_SECONDS - MARGIN_SECONDS)
    const grantId = await touchable(TOUCH_CLIENTS[1]!, stamp)
    expect(await touchGrant(grantId)).toBe(false)
    expect((await grantRow(grantId)).lastUsedAt).toEqual(stamp)
  })

  it('a stamp past the interval moves to now', async () => {
    const stamp = secondsAgo(GRANT_TOUCH_INTERVAL_SECONDS + MARGIN_SECONDS)
    const grantId = await touchable(TOUCH_CLIENTS[2]!, stamp)
    const before = secondsAgo(MARGIN_SECONDS)
    expect(await touchGrant(grantId)).toBe(true)
    expect((await grantRow(grantId)).lastUsedAt!.getTime()).toBeGreaterThan(before.getTime())
  })

  it('a revoked grant is not touched', async () => {
    const grantId = await touchable(TOUCH_CLIENTS[3]!, null, secondsAgo(MARGIN_SECONDS))
    expect(await touchGrant(grantId)).toBe(false)
    expect((await grantRow(grantId)).lastUsedAt).toBeNull()
  })
})

describe('sweep', () => {
  const SWEEP_CLIENT = 'dcr_pg-sweep-client'
  const ORPHANED_CLIENT = 'dcr_pg-sweep-orphaned'
  const OLD_UNUSED = 'dcr_pg-sweep-old-unused'
  const NEW_UNUSED = 'dcr_pg-sweep-new-unused'
  const OLD_CIMD = 'https://sweep.example.test/oauth/metadata.json'
  const STALE_CIMD = 'https://sweep.example.test/stale.json'
  const RECENT_CIMD = 'https://sweep.example.test/recent.json'
  const NEW_STALE_CIMD = 'https://sweep.example.test/new-stale.json'
  const GRANTED_CIMD = 'https://sweep.example.test/granted.json'

  /** Just inside the retention (kept) and just past it (deleted). */
  const inside = (retention: number): Date => secondsAgo(retention - MARGIN_SECONDS)
  const past = (retention: number): Date => secondsAgo(retention + MARGIN_SECONDS)

  function sweepToken(grantId: string, extra: Partial<NewToken>): NewToken {
    return {
      id: randomUUID(),
      tokenHash: randomUUID(),
      kind: 'refresh',
      grantId,
      userId: OWNER,
      clientId: SWEEP_CLIENT,
      familyId: randomUUID(),
      scopes: EVERY_SCOPE,
      resource: RESOURCE,
      expiresAt: secondsFromNow(FAR_FUTURE_SECONDS),
      familyExpiresAt: secondsFromNow(FAR_FUTURE_SECONDS),
      ...extra,
    }
  }

  const kept: Record<string, string> = {}
  const deleted: Record<string, string> = {}

  beforeAll(async () => {
    // Every earlier case's rows go first (the cascade takes grants, codes and tokens).
    await db.delete(oauthClients)
    const daysOld = secondsAgo(2 * UNUSED_CLIENT_SECONDS)
    const dcr = (id: string, createdAt: Date): typeof oauthClients.$inferInsert => ({
      id,
      kind: 'dcr',
      clientName: 'PG client',
      redirectUris: [REDIRECT_URI],
      createdAt,
    })
    const cimd = (
      id: string,
      createdAt: Date,
      metadataExpiresAt: Date,
    ): typeof oauthClients.$inferInsert => ({
      ...dcr(id, createdAt),
      kind: 'cimd',
      metadataFetchedAt: createdAt,
      metadataExpiresAt,
    })
    await db.insert(oauthClients).values([
      dcr(SWEEP_CLIENT, daysOld),
      dcr(ORPHANED_CLIENT, daysOld),
      dcr(OLD_UNUSED, past(UNUSED_CLIENT_SECONDS)),
      dcr(NEW_UNUSED, inside(UNUSED_CLIENT_SECONDS)),
      { ...dcr(OLD_CIMD, daysOld), kind: 'cimd' },
      // Unused CIMD rows go once their metadata is a day stale; a row still
      // inside that day, a row made inside the last day, or one with any
      // grant (revoked too) stays.
      cimd(STALE_CIMD, daysOld, past(STALE_CIMD_CLIENT_SECONDS)),
      cimd(RECENT_CIMD, daysOld, inside(STALE_CIMD_CLIENT_SECONDS)),
      cimd(NEW_STALE_CIMD, inside(UNUSED_CLIENT_SECONDS), past(STALE_CIMD_CLIENT_SECONDS)),
      cimd(GRANTED_CIMD, daysOld, past(STALE_CIMD_CLIENT_SECONDS)),
    ])
    const grant = (clientId: string, revokedAt: Date | null): typeof oauthGrants.$inferInsert => ({
      userId: OWNER,
      clientId,
      clientNameSnapshot: 'PG client',
      redirectHost: REDIRECT_HOST,
      scopes: EVERY_SCOPE,
      revokedAt,
    })
    const grants = await db
      .insert(oauthGrants)
      .values([
        grant(SWEEP_CLIENT, null),
        grant(SWEEP_CLIENT, inside(REVOKED_GRANT_RETENTION_SECONDS)),
        grant(ORPHANED_CLIENT, past(REVOKED_GRANT_RETENTION_SECONDS)),
        grant(GRANTED_CIMD, inside(REVOKED_GRANT_RETENTION_SECONDS)),
      ])
      .returning({ id: oauthGrants.id })
    const [live, revokedKept, revokedGone] = grants.map((row) => row.id) as [string, string, string]
    kept.liveGrant = live
    kept.revokedGrant = revokedKept
    deleted.revokedGrant = revokedGone

    const code = (codeHash: string, expiresAt: Date): typeof oauthCodes.$inferInsert => ({
      codeHash,
      grantId: live,
      clientId: SWEEP_CLIENT,
      redirectUri: REDIRECT_URI,
      codeChallenge: pkceChallengeOf(randomToken()),
      resource: RESOURCE,
      scopes: EVERY_SCOPE,
      familyId: randomUUID(),
      expiresAt,
    })
    kept.code = randomUUID()
    deleted.code = randomUUID()
    await db
      .insert(oauthCodes)
      .values([
        code(kept.code, inside(CODE_RETENTION_SECONDS)),
        code(deleted.code, past(CODE_RETENTION_SECONDS)),
      ])

    const week = TOKEN_RETENTION_SECONDS
    const tokens: Record<string, NewToken> = {
      keptExpired: sweepToken(live, { kind: 'access', expiresAt: inside(week) }),
      goneExpired: sweepToken(live, { kind: 'access', expiresAt: past(week) }),
      keptRevoked: sweepToken(live, { revokedAt: inside(week), revokedReason: 'reuse' }),
      goneRevoked: sweepToken(live, { revokedAt: past(week), revokedReason: 'client_revoked' }),
      // A rotated row is what detects a reuse: its own expiry and revoke do not count.
      keptRotated: sweepToken(live, {
        expiresAt: past(week),
        revokedAt: past(week),
        revokedReason: 'rotated',
      }),
      keptRotatedNearCap: sweepToken(live, {
        expiresAt: past(week),
        revokedAt: past(week),
        revokedReason: 'rotated',
        familyExpiresAt: inside(week),
      }),
      goneRotatedPastCap: sweepToken(live, {
        expiresAt: past(week),
        revokedAt: past(week),
        revokedReason: 'rotated',
        familyExpiresAt: past(week),
      }),
      goneLivePastCap: sweepToken(live, { familyExpiresAt: past(week) }),
      keptUnderRevokedGrant: sweepToken(revokedKept, {}),
      // Not counted in `tokens`: the grant's delete cascades to it.
      goneUnderRevokedGrant: sweepToken(revokedGone, {}),
    }
    await db.insert(oauthTokens).values(Object.values(tokens))
    for (const [name, row] of Object.entries(tokens)) {
      ;(name.startsWith('kept') ? kept : deleted)[name] = row.id!
    }

    const audit = (grantId: string | null, createdAt: Date): typeof mcpAuditLog.$inferInsert => ({
      userId: OWNER,
      grantId,
      clientName: 'PG client',
      tool: 'createEvent',
      action: 'create',
      outcome: 'ok',
      createdAt,
    })
    const auditRows = await db
      .insert(mcpAuditLog)
      .values([
        audit(live, inside(AUDIT_RETENTION_SECONDS)),
        audit(live, past(AUDIT_RETENTION_SECONDS)),
        // A row whose grant is gone (set null) ages out the same way.
        audit(null, past(AUDIT_RETENTION_SECONDS)),
      ])
      .returning({ id: mcpAuditLog.id })
    const [auditKept, auditGone, auditOrphanGone] = auditRows.map((row) => row.id) as [
      string,
      string,
      string,
    ]
    kept.audit = auditKept
    deleted.audit = auditGone
    deleted.auditOrphan = auditOrphanGone
  })

  async function exists(
    table: 'codes' | 'tokens' | 'grants' | 'clients' | 'audit',
    id: string,
  ): Promise<boolean> {
    const query = {
      audit: () => db.select().from(mcpAuditLog).where(eq(mcpAuditLog.id, id)),
      codes: () => db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, id)),
      tokens: () => db.select().from(oauthTokens).where(eq(oauthTokens.id, id)),
      grants: () => db.select().from(oauthGrants).where(eq(oauthGrants.id, id)),
      clients: () => db.select().from(oauthClients).where(eq(oauthClients.id, id)),
    }[table]
    return (await query()).length > 0
  }

  it('deletes each row just past its retention and keeps each row just inside it', async () => {
    expect(await sweep()).toEqual({ codes: 1, tokens: 4, grants: 1, clients: 2, audit: 2 })
    expect(await exists('audit', kept.audit!)).toBe(true)
    expect(await exists('audit', deleted.audit!)).toBe(false)
    expect(await exists('audit', deleted.auditOrphan!)).toBe(false)
    expect(await exists('codes', kept.code!)).toBe(true)
    expect(await exists('codes', deleted.code!)).toBe(false)
    for (const name of [
      'keptExpired',
      'keptRevoked',
      'keptRotated',
      'keptRotatedNearCap',
      'keptUnderRevokedGrant',
    ]) {
      expect([name, await exists('tokens', kept[name]!)]).toEqual([name, true])
    }
    for (const name of [
      'goneExpired',
      'goneRevoked',
      'goneRotatedPastCap',
      'goneLivePastCap',
      'goneUnderRevokedGrant',
    ]) {
      expect([name, await exists('tokens', deleted[name]!)]).toEqual([name, false])
    }
    expect(await exists('grants', kept.liveGrant!)).toBe(true)
    expect(await exists('grants', kept.revokedGrant!)).toBe(true)
    expect(await exists('grants', deleted.revokedGrant!)).toBe(false)
    expect(await exists('clients', OLD_UNUSED)).toBe(false)
    expect(await exists('clients', NEW_UNUSED)).toBe(true)
    expect(await exists('clients', SWEEP_CLIENT)).toBe(true)
    expect(await exists('clients', OLD_CIMD)).toBe(true)
    expect(await exists('clients', STALE_CIMD)).toBe(false)
    expect(await exists('clients', RECENT_CIMD)).toBe(true)
    expect(await exists('clients', NEW_STALE_CIMD)).toBe(true)
    expect(await exists('clients', GRANTED_CIMD)).toBe(true)
    // One statement, one snapshot: the client whose only grant this sweep
    // deleted still had it in view, so it goes on the next run.
    expect(await exists('clients', ORPHANED_CLIENT)).toBe(true)
  })

  it('the next run takes the client orphaned by the last one, and nothing else', async () => {
    expect(await sweep()).toEqual({ codes: 0, tokens: 0, grants: 0, clients: 1, audit: 0 })
    expect(await exists('clients', ORPHANED_CLIENT)).toBe(false)
    expect(await exists('clients', SWEEP_CLIENT)).toBe(true)
  })
})

describe('listConnections', () => {
  const VIEWER = '1d000000-0000-4000-8000-00000000001d'
  const STRANGER = '1e000000-0000-4000-8000-00000000001e'
  const LONER = '1f000000-0000-4000-8000-00000000001f'
  const LIST_CLIENTS = ['live', 'revoked', 'stranger'].map((name) => `dcr_pg-list-${name}`)
  const EVENT = '7a000000-0000-4000-8000-00000000007a'
  const EXTRA_ROWS = 5

  let liveGrant = ''
  let strangerGrant = ''

  beforeAll(async () => {
    await db.insert(users).values([
      { id: VIEWER, email: 'pg-store-viewer@example.test', plan: 'pro' },
      { id: STRANGER, email: 'pg-store-stranger@example.test', plan: 'pro' },
      { id: LONER, email: 'pg-store-loner@example.test', plan: 'pro' },
    ])
    await db.insert(oauthClients).values(
      LIST_CLIENTS.map((id) => ({
        id,
        kind: 'dcr' as const,
        clientName: 'PG list client',
        redirectUris: [REDIRECT_URI],
      })),
    )
    liveGrant = await grantFor(VIEWER, LIST_CLIENTS[0]!, READ_ONLY)
    const revokedGrant = await grantFor(VIEWER, LIST_CLIENTS[1]!)
    expect(await revokeConnection(VIEWER, revokedGrant)).toBe(true)
    strangerGrant = await grantFor(STRANGER, LIST_CLIENTS[2]!)
    // More rows than the cap, one second apart, the newest naming an event.
    const total = CONNECTION_ACTIVITY_LIMIT + EXTRA_ROWS
    await db.insert(mcpAuditLog).values(
      Array.from({ length: total }, (_, index) => ({
        userId: VIEWER,
        grantId: liveGrant,
        clientName: 'PG list client',
        tool: `tool_${index}`,
        action: 'event.update',
        outcome: 'ok' as const,
        targetId: index === total - 1 ? EVENT : null,
        createdAt: secondsAgo(total - index),
      })),
    )
    // A row under the viewer's grant id but another user's: never shown.
    await db.insert(mcpAuditLog).values({
      userId: STRANGER,
      grantId: liveGrant,
      clientName: 'PG list client',
      tool: 'planted',
      action: 'event.update',
      outcome: 'ok',
      createdAt: secondsFromNow(MARGIN_SECONDS),
    })
  })

  it('answers only the live grant of the caller, with its newest audit rows, capped', async () => {
    const connections = await listConnections(VIEWER)
    expect(connections.map((connection) => connection.grantId)).toEqual([liveGrant])
    const [connection] = connections
    expect(connection).toMatchObject({
      clientName: 'PG client',
      redirectHost: REDIRECT_HOST,
      scopes: READ_ONLY,
      lastUsedAt: null,
    })
    expect(connection!.connectedAt).toBeInstanceOf(Date)
    const { activity } = connection!
    expect(activity).toHaveLength(CONNECTION_ACTIVITY_LIMIT)
    expect(activity[0]).toMatchObject({
      tool: `tool_${CONNECTION_ACTIVITY_LIMIT + EXTRA_ROWS - 1}`,
      outcome: 'ok',
      targetId: EVENT,
    })
    expect(activity.at(-1)!.tool).toBe(`tool_${EXTRA_ROWS}`)
    expect(activity.every((row) => row.tool !== 'planted')).toBe(true)
    const times = activity.map((row) => row.at.getTime())
    expect(times).toEqual([...times].sort((a, b) => b - a))
  })

  it("never answers another user's grant, and a user with none gets an empty list", async () => {
    const strangers = await listConnections(STRANGER)
    expect(strangers.map((connection) => connection.grantId)).toEqual([strangerGrant])
    expect(strangers[0]!.activity).toEqual([])
    expect(await listConnections(LONER)).toEqual([])
  })
})
