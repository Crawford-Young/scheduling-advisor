import { beforeAll, describe, expect, it, vi } from 'vitest'

// The OAuth tables of the hosted MCP connector (migration 0041_mcp_oauth,
// cybond-specs#37) on a real Postgres, applied from 0000 by the neon-http
// migrator like every migration here. The authorization server's statements
// rely on these constraints, so each one is shown holding: the partial unique
// index behind "one live connection per user and client" (and the grant
// upsert that targets it), unique secret hashes, the CHECKs, and the delete
// rules (account delete removes every OAuth row; a grant's audit rows outlive
// it with no grant).

vi.mock('server-only', () => ({}))

import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { mcpAuditLog, oauthClients, oauthCodes, oauthGrants, oauthTokens, users } from '@/db/schema'
import type { McpScope } from '@/server/mcp/actor'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '0d000000-0000-4000-8000-00000000000d'
const OTHER = '0e000000-0000-4000-8000-00000000000e'
const DCR_CLIENT = 'dcr_pg-oauth-client'
const CIMD_CLIENT = 'https://client.example.test/oauth/metadata.json'
const RESOURCE = 'https://cybond.example.test/api/mcp'
const SCOPES: readonly McpScope[] = ['cybond.read', 'cybond.write']
const UNIQUE_VIOLATION = '23505'
const CHECK_VIOLATION = '23514'
const MS_PER_MINUTE = 60_000
const ACCESS_TTL_MINUTES = 30
const MAX_CLIENT_ID_LENGTH = 255
const MAX_CLIENT_NAME_LENGTH = 80
const MAX_REDIRECT_URIS = 5
const OAUTH_TABLES = [
  'mcp_audit_log',
  'oauth_clients',
  'oauth_codes',
  'oauth_grants',
  'oauth_tokens',
] as const

type NewGrant = typeof oauthGrants.$inferInsert
type NewToken = typeof oauthTokens.$inferInsert

/** The Postgres SQLSTATE a write failed with, wherever the driver put it. */
async function sqlStateOf(write: Promise<unknown>): Promise<string | undefined> {
  try {
    await write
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

function minutesFromNow(minutes: number): Date {
  return new Date(Date.now() + minutes * MS_PER_MINUTE)
}

function client(id: string, kind: 'dcr' | 'cimd' = 'dcr'): typeof oauthClients.$inferInsert {
  return { id, kind, clientName: 'PG client', redirectUris: ['https://client.example.test/cb'] }
}

function grant(userId: string, clientId: string, extra: Partial<NewGrant> = {}): NewGrant {
  return {
    userId,
    clientId,
    clientNameSnapshot: 'PG client',
    redirectHost: 'client.example.test',
    scopes: SCOPES,
    ...extra,
  }
}

function token(grantId: string, userId: string, extra: Partial<NewToken> = {}): NewToken {
  return {
    id: randomUUID(),
    tokenHash: randomUUID(),
    kind: 'access',
    grantId,
    userId,
    clientId: DCR_CLIENT,
    familyId: randomUUID(),
    scopes: SCOPES,
    resource: RESOURCE,
    expiresAt: minutesFromNow(ACCESS_TTL_MINUTES),
    familyExpiresAt: minutesFromNow(ACCESS_TTL_MINUTES),
    ...extra,
  }
}

async function newGrant(userId: string, clientId: string = DCR_CLIENT): Promise<string> {
  const [row] = await db
    .insert(oauthGrants)
    .values(grant(userId, clientId))
    .returning({ id: oauthGrants.id })
  return row!.id
}

async function newCode(grantId: string): Promise<string> {
  const codeHash = randomUUID()
  await db.insert(oauthCodes).values({
    codeHash,
    grantId,
    clientId: DCR_CLIENT,
    redirectUri: 'https://client.example.test/cb',
    codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    resource: RESOURCE,
    scopes: SCOPES,
    familyId: randomUUID(),
    expiresAt: minutesFromNow(1),
  })
  return codeHash
}

async function newAudit(userId: string, grantId: string): Promise<string> {
  const [row] = await db
    .insert(mcpAuditLog)
    .values({
      userId,
      grantId,
      clientName: 'PG client',
      tool: 'update_event',
      targetId: randomUUID(),
      action: 'Moved event',
      outcome: 'ok',
    })
    .returning({ id: mcpAuditLog.id })
  return row!.id
}

/** The upsert the consent action runs (§2.3): its ON CONFLICT names the partial unique index. */
async function upsertGrant(
  userId: string,
  scopes: readonly McpScope[],
  clientId: string = DCR_CLIENT,
): Promise<string> {
  const [row] = await db
    .insert(oauthGrants)
    .values(grant(userId, clientId, { scopes }))
    .onConflictDoUpdate({
      target: [oauthGrants.userId, oauthGrants.clientId],
      targetWhere: sql`${oauthGrants.revokedAt} IS NULL`,
      set: { scopes: sql`excluded.scopes` },
    })
    .returning({ id: oauthGrants.id })
  return row!.id
}

async function countWhere(table: 'grants' | 'codes' | 'tokens', userId: string): Promise<number> {
  const rows =
    table === 'grants'
      ? await db.select().from(oauthGrants).where(eq(oauthGrants.userId, userId))
      : table === 'tokens'
        ? await db.select().from(oauthTokens).where(eq(oauthTokens.userId, userId))
        : await db
            .select({ codeHash: oauthCodes.codeHash })
            .from(oauthCodes)
            .innerJoin(oauthGrants, eq(oauthGrants.id, oauthCodes.grantId))
            .where(eq(oauthGrants.userId, userId))
  return rows.length
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-oauth-owner@example.test', name: 'Owner' },
    { id: OTHER, email: 'pg-oauth-other@example.test', name: 'Other' },
  ])
  await db.insert(oauthClients).values([client(DCR_CLIENT), client(CIMD_CLIENT, 'cimd')])
})

describe('the migration', () => {
  it('creates the five tables with every instant column a timestamptz', async () => {
    const result = await db.execute<{ table_name: string; column_name: string; data_type: string }>(
      sql`SELECT table_name, column_name, data_type FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name LIKE ANY (ARRAY['oauth_%', 'mcp_audit_log'])
            AND (column_name LIKE '%\_at' OR data_type LIKE 'timestamp%')
          ORDER BY table_name, column_name`,
    )
    expect([...new Set(result.rows.map((row) => row.table_name))]).toEqual([...OAUTH_TABLES])
    expect(result.rows.length).toBeGreaterThan(0)
    for (const row of result.rows) expect(row.data_type).toBe('timestamp with time zone')
  })

  it('makes the live-grant index unique and partial on revoked_at', async () => {
    const result = await db.execute<{ indexdef: string }>(
      sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'oauth_grants_user_client_live'`,
    )
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]!.indexdef).toMatch(/^CREATE UNIQUE INDEX .*\(user_id, client_id\)/)
    expect(result.rows[0]!.indexdef).toMatch(/WHERE \(revoked_at IS NULL\)$/)
  })
})

describe('one live connection per (user, client)', () => {
  it('refuses a second live grant, allows one after a revoke, and leaves other users alone', async () => {
    const first = await newGrant(OWNER)
    expect(await sqlStateOf(db.insert(oauthGrants).values(grant(OWNER, DCR_CLIENT)))).toBe(
      UNIQUE_VIOLATION,
    )
    // Another user, and the same user with another client, are other connections.
    await newGrant(OTHER)
    await newGrant(OWNER, CIMD_CLIENT)

    await db.update(oauthGrants).set({ revokedAt: new Date() }).where(eq(oauthGrants.id, first))
    const second = await newGrant(OWNER)
    expect(second).not.toBe(first)
    expect(await sqlStateOf(db.insert(oauthGrants).values(grant(OWNER, DCR_CLIENT)))).toBe(
      UNIQUE_VIOLATION,
    )
  })

  it('lets the consent upsert target the index: a live grant is updated, not duplicated', async () => {
    await db.delete(oauthGrants).where(eq(oauthGrants.userId, OTHER))
    const created = await upsertGrant(OTHER, ['cybond.read'])
    const updated = await upsertGrant(OTHER, SCOPES)

    expect(updated).toBe(created)
    const rows = await db.select().from(oauthGrants).where(eq(oauthGrants.userId, OTHER))
    expect(rows.map((row) => [row.id, row.scopes])).toEqual([[created, SCOPES]])
  })
})

describe('secret hashes are unique', () => {
  it('refuses a second token with the same hash, whatever its kind', async () => {
    const grantId = await upsertGrant(OWNER, SCOPES, CIMD_CLIENT)
    const tokenHash = randomUUID()
    await db.insert(oauthTokens).values(token(grantId, OWNER, { tokenHash }))

    const again = db
      .insert(oauthTokens)
      .values(token(grantId, OWNER, { tokenHash, kind: 'refresh' }))
    expect(await sqlStateOf(again)).toBe(UNIQUE_VIOLATION)
  })

  it('refuses a second code with the same hash', async () => {
    const grantId = await upsertGrant(OWNER, SCOPES, CIMD_CLIENT)
    const codeHash = await newCode(grantId)
    const [row] = await db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, codeHash))

    expect(await sqlStateOf(db.insert(oauthCodes).values({ ...row!, usedAt: null }))).toBe(
      UNIQUE_VIOLATION,
    )
  })

  it('accepts a rotation that names its successor before the successor exists', async () => {
    const grantId = await upsertGrant(OWNER, SCOPES, CIMD_CLIENT)
    const refresh = token(grantId, OWNER, { kind: 'refresh' })
    await db.insert(oauthTokens).values(refresh)

    const successor = randomUUID()
    const rotated = await db
      .update(oauthTokens)
      .set({ revokedAt: new Date(), revokedReason: 'rotated', replacedBy: successor })
      .where(eq(oauthTokens.id, refresh.id!))
      .returning({ replacedBy: oauthTokens.replacedBy })
    expect(rotated).toEqual([{ replacedBy: successor }])
  })
})

describe('the CHECKs', () => {
  it.each([
    ['a dcr kind on an https id', { ...client('https://dcr.example.test/x'), kind: 'dcr' }],
    ['a cimd kind on a dcr id', { ...client('dcr_cimd-kind'), kind: 'cimd' }],
    ['an unknown kind', { ...client('dcr_unknown-kind'), kind: 'other' }],
    ['an id over the limit', client(`dcr_${'x'.repeat(MAX_CLIENT_ID_LENGTH)}`)],
    ['an empty name', { ...client('dcr_empty-name'), clientName: '' }],
    [
      'a name over the limit',
      { ...client('dcr_long-name'), clientName: 'n'.repeat(MAX_CLIENT_NAME_LENGTH + 1) },
    ],
    ['no redirect URI', { ...client('dcr_no-uris'), redirectUris: [] }],
    [
      'too many redirect URIs',
      {
        ...client('dcr_many-uris'),
        redirectUris: Array.from(
          { length: MAX_REDIRECT_URIS + 1 },
          (_, i) => `https://client.example.test/cb${i}`,
        ),
      },
    ],
    ['redirect URIs that are not a list', { ...client('dcr_uri-object'), redirectUris: {} }],
  ])('oauth_clients refuses %s', async (_label, row) => {
    const insert = db.insert(oauthClients).values(row as typeof oauthClients.$inferInsert)
    expect(await sqlStateOf(insert)).toBe(CHECK_VIOLATION)
  })

  it('oauth_clients accepts the limits themselves', async () => {
    const id = `https://${'h'.repeat(MAX_CLIENT_ID_LENGTH - 'https://'.length)}`
    await db.insert(oauthClients).values({
      ...client(id, 'cimd'),
      clientName: 'n'.repeat(MAX_CLIENT_NAME_LENGTH),
      redirectUris: Array.from({ length: MAX_REDIRECT_URIS }, (_, i) => `https://h.test/${i}`),
    })
    expect(await db.select().from(oauthClients).where(eq(oauthClients.id, id))).toHaveLength(1)
  })

  it('oauth_tokens refuses an unknown kind and an unknown revocation reason', async () => {
    const grantId = await upsertGrant(OTHER, SCOPES, CIMD_CLIENT)
    const badKind = db
      .insert(oauthTokens)
      .values({ ...token(grantId, OTHER), kind: 'id' } as unknown as NewToken)
    const badReason = db
      .insert(oauthTokens)
      .values({ ...token(grantId, OTHER), revokedReason: 'expired' } as unknown as NewToken)
    expect(await sqlStateOf(badKind)).toBe(CHECK_VIOLATION)
    expect(await sqlStateOf(badReason)).toBe(CHECK_VIOLATION)
  })

  it('mcp_audit_log refuses an outcome a tool call cannot end with', async () => {
    const insert = db.insert(mcpAuditLog).values({
      userId: OTHER,
      clientName: 'PG client',
      tool: 'update_event',
      action: 'Moved event',
      outcome: 'maybe',
    } as unknown as typeof mcpAuditLog.$inferInsert)
    expect(await sqlStateOf(insert)).toBe(CHECK_VIOLATION)
  })
})

describe('the delete rules', () => {
  it('a deleted grant takes its codes and tokens, and keeps its audit rows with no grant', async () => {
    const clientId = 'dcr_pg-deleted-grant'
    await db.insert(oauthClients).values(client(clientId))
    const grantId = await newGrant(OTHER, clientId)
    const codeHash = await newCode(grantId)
    const issued = token(grantId, OTHER)
    await db.insert(oauthTokens).values(issued)
    const auditId = await newAudit(OTHER, grantId)

    await db.delete(oauthGrants).where(eq(oauthGrants.id, grantId))

    expect(await db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, codeHash))).toEqual([])
    expect(await db.select().from(oauthTokens).where(eq(oauthTokens.id, issued.id!))).toEqual([])
    const [audit] = await db.select().from(mcpAuditLog).where(eq(mcpAuditLog.id, auditId))
    expect(audit?.grantId).toBeNull()
    expect(audit?.clientName).toBe('PG client')
  })

  it('a deleted client takes its grants, and through them their codes and tokens', async () => {
    const clientId = 'dcr_pg-deleted-client'
    await db.insert(oauthClients).values(client(clientId))
    const grantId = await newGrant(OTHER, clientId)
    const codeHash = await newCode(grantId)
    const issued = token(grantId, OTHER, { clientId })
    await db.insert(oauthTokens).values(issued)

    await db.delete(oauthClients).where(eq(oauthClients.id, clientId))

    expect(await db.select().from(oauthGrants).where(eq(oauthGrants.id, grantId))).toEqual([])
    expect(await db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, codeHash))).toEqual([])
    expect(await db.select().from(oauthTokens).where(eq(oauthTokens.id, issued.id!))).toEqual([])
  })

  it('an account delete removes every OAuth row of that user and none of another’s', async () => {
    const leaving = randomUUID()
    await db.insert(users).values({ id: leaving, email: 'pg-oauth-leaving@example.test' })
    const grantId = await newGrant(leaving)
    await newCode(grantId)
    await db
      .insert(oauthTokens)
      .values([token(grantId, leaving), token(grantId, leaving, { kind: 'refresh' })])
    await newAudit(leaving, grantId)
    const before = {
      grants: await countWhere('grants', OWNER),
      codes: await countWhere('codes', OWNER),
      tokens: await countWhere('tokens', OWNER),
    }
    expect(before.grants).toBeGreaterThan(0)
    expect(before.tokens).toBeGreaterThan(0)

    await db.delete(users).where(eq(users.id, leaving))

    expect(await countWhere('grants', leaving)).toBe(0)
    expect(await countWhere('codes', leaving)).toBe(0)
    expect(await countWhere('tokens', leaving)).toBe(0)
    expect(await db.select().from(mcpAuditLog).where(eq(mcpAuditLog.userId, leaving))).toEqual([])
    expect({
      grants: await countWhere('grants', OWNER),
      codes: await countWhere('codes', OWNER),
      tokens: await countWhere('tokens', OWNER),
    }).toEqual(before)
  })
})
