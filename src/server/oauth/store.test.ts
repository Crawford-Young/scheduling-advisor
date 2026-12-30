// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The OAuth store's statements as they leave the app: a real drizzle
// neon-http instance over a recording client (the src/server/event-moves.test.ts
// pattern). Each method must be ONE statement (neon-http has no
// transactions), and its WHERE must carry the conditions that make it safe on
// its own. What those statements do on Postgres is held by
// tests/integration/oauth-store.pg.test.ts.

const client = vi.hoisted(() => ({
  fn: vi.fn(),
  rows: [] as Record<string, unknown>[][],
}))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/neon-http')
  return { db: drizzle(client.fn as never) }
})

import {
  ACCESS_TOKEN_TTL_SECONDS,
  CODE_RETENTION_SECONDS,
  CODE_TTL_SECONDS,
  FAMILY_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  REVOKED_GRANT_RETENTION_SECONDS,
  TOKEN_RETENTION_SECONDS,
  UNUSED_CLIENT_SECONDS,
  STALE_CIMD_CLIENT_SECONDS,
  findAccessToken,
  findClient,
  findCode,
  findRefreshToken,
  insertCode,
  insertDcrClient,
  keepFirstPartyClient,
  redeemCode,
  revokeCodeFamily,
  revokeConnection,
  revokeFamily,
  revokeReusedFamily,
  rotateRefreshToken,
  spendCode,
  sweep,
  touchGrant,
  reserveAuditRow,
  finishAuditRow,
  AUDIT_RETENTION_SECONDS,
  GRANT_TOUCH_INTERVAL_SECONDS,
  CONNECTION_ACTIVITY_LIMIT,
  listConnections,
  upsertCimdClient,
  upsertGrant,
} from './store'

const USER = '0d000000-0000-4000-8000-00000000000d'
const GRANT = '1a000000-0000-4000-8000-00000000001a'
const FAMILY = '2b000000-0000-4000-8000-00000000002b'
const CLIENT = 'dcr_store-client'
const RESOURCE = 'https://cybond.example.test/api/mcp'
const STAMP = '2026-12-09 10:00:00+00'
const PAIR = {
  accessId: '3c000000-0000-4000-8000-00000000003c',
  accessHash: 'a'.repeat(64),
  refreshId: '4d000000-0000-4000-8000-00000000004d',
  refreshHash: 'b'.repeat(64),
} as const
const SECONDS_PER_DAY = 86_400
/** A token's scopes as read: only those its grant still holds, in the token's order. */
const INTERSECTED_SCOPES =
  /\(select coalesce\(jsonb_agg\(s.scope order by s.ord\), '\[\]'::jsonb\) from jsonb_array_elements_text\(t.scopes\) with ordinality as s\(scope, ord\) where g.scopes @> jsonb_build_array\(s.scope\)\) as scopes/

/** The statements sent: whitespace collapsed (none inside brackets) and lower-cased, so a case reads its shape. */
function sent(): { readonly text: string; readonly params: readonly unknown[] }[] {
  return client.fn.mock.calls.map(([text, params]) => ({
    text: String(text)
      .replace(/\s+/g, ' ')
      .replace(/\( /g, '(')
      .replace(/ \)/g, ')')
      .trim()
      .toLowerCase(),
    params: params as unknown[],
  }))
}

function only(): { readonly text: string; readonly params: readonly unknown[] } {
  const all = sent()
  expect(all).toHaveLength(1)
  return all[0]!
}

beforeEach(() => {
  client.fn.mockReset()
  client.rows = []
  client.fn.mockImplementation(async () => ({ rows: client.rows.shift() ?? [], fields: [] }))
})

const CLIENT_ROW = {
  id: CLIENT,
  kind: 'dcr',
  client_name: 'Store client',
  redirect_uris: ['https://client.example.test/cb'],
  client_uri: null,
  metadata_expires_at: null,
}

describe('clients', () => {
  it('finds a client by id, mapped, or null', async () => {
    client.rows.push([CLIENT_ROW], [{ ...CLIENT_ROW, kind: 'cimd', metadata_expires_at: STAMP }])
    expect(await findClient(CLIENT)).toEqual({
      id: CLIENT,
      kind: 'dcr',
      clientName: 'Store client',
      redirectUris: ['https://client.example.test/cb'],
      clientUri: null,
      metadataExpiresAt: null,
    })
    expect((await findClient(CLIENT))?.metadataExpiresAt).toEqual(new Date(STAMP))
    expect(await findClient('dcr_missing')).toBeNull()
    const [first] = sent()
    expect(first!.text).toMatch(/from oauth_clients where id = \$1$/)
    expect(first!.params).toEqual([CLIENT])
  })

  it('throws a clear error when the upsert returns no row', async () => {
    client.rows.push([])
    await expect(
      upsertCimdClient({
        id: 'https://client.example.test/meta.json',
        clientName: 'Meta',
        redirectUris: ['https://client.example.test/cb'],
        clientUri: null,
        cacheSeconds: 300,
      }),
    ).rejects.toThrow('CIMD client upsert returned no row')
  })

  it('throws a clear error when the DCR insert returns no row', async () => {
    client.rows.push([])
    await expect(
      insertDcrClient({
        clientName: 'Dcr',
        redirectUris: ['https://client.example.test/cb'],
        clientUri: null,
      }),
    ).rejects.toThrow('DCR client insert returned no row')
  })

  it('upserts a CIMD client by id in one statement, stamping its cache window in SQL', async () => {
    const id = 'https://client.example.test/meta.json'
    client.rows.push([{ ...CLIENT_ROW, id, kind: 'cimd', metadata_expires_at: STAMP }])
    const row = await upsertCimdClient({
      id,
      clientName: 'Meta',
      redirectUris: ['https://client.example.test/cb'],
      clientUri: 'https://client.example.test',
      cacheSeconds: 300,
    })
    expect(row.kind).toBe('cimd')
    const { text, params } = only()
    expect(text).toMatch(
      /^insert into oauth_clients .* values \(\$1, 'cimd', \$2, \$3::jsonb, \$4, now\(\), now\(\) \+ \$5::int \* interval '1 second'\)/,
    )
    expect(text).toMatch(
      /on conflict \(id\) do update set client_name = excluded.client_name, redirect_uris = excluded.redirect_uris, client_uri = excluded.client_uri, metadata_fetched_at = excluded.metadata_fetched_at, metadata_expires_at = excluded.metadata_expires_at returning/,
    )
    expect(params).toEqual([
      id,
      'Meta',
      '["https://client.example.test/cb"]',
      'https://client.example.test',
      300,
    ])
  })

  it('inserts a DCR client under a fresh dcr_ id, no cache stamps', async () => {
    client.rows.push([CLIENT_ROW])
    await insertDcrClient({
      clientName: 'Dyn',
      redirectUris: ['http://127.0.0.1/cb'],
      clientUri: null,
    })
    const { text, params } = only()
    expect(text).toMatch(
      /^insert into oauth_clients \(id, kind, client_name, redirect_uris, client_uri\) values \(\$1, 'dcr', \$2, \$3::jsonb, \$4\) returning/,
    )
    expect(String(params[0])).toMatch(/^dcr_[A-Za-z0-9_-]{22}$/)
    expect(params.slice(1)).toEqual(['Dyn', '["http://127.0.0.1/cb"]', null])
  })
})

describe('grants and codes', () => {
  it('upserts the live grant through the partial unique index and answers its id', async () => {
    client.rows.push([{ id: GRANT }])
    const id = await upsertGrant({
      userId: USER,
      clientId: CLIENT,
      clientName: 'Store client',
      redirectHost: 'client.example.test',
      scopes: ['cybond.read'],
    })
    expect(id).toBe(GRANT)
    const { text, params } = only()
    expect(text).toMatch(
      /^with prior as \(select id, scopes from oauth_grants where user_id = \$1 and client_id = \$2 and revoked_at is null\)/,
    )
    expect(text).toMatch(
      /on conflict \(user_id, client_id\) where revoked_at is null do update set scopes = excluded.scopes, client_name_snapshot = excluded.client_name_snapshot, redirect_host = excluded.redirect_host returning id\)/,
    )
    expect(params).toEqual([
      USER,
      CLIENT,
      USER,
      CLIENT,
      'Store client',
      'client.example.test',
      '["cybond.read"]',
      USER,
      '["cybond.read"]',
    ])
  })

  it('revokes the live tokens of a grant whose re-consent narrows its scopes, in the same statement', async () => {
    client.rows.push([{ id: GRANT }])
    await upsertGrant({
      userId: USER,
      clientId: CLIENT,
      clientName: 'Store client',
      redirectHost: 'client.example.test',
      scopes: ['cybond.read'],
    })
    const { text } = only()
    expect(text).toMatch(
      /narrowed as \(update oauth_tokens t set revoked_at = now\(\), revoked_reason = 'user_revoked' from prior p where t.grant_id = p.id and t.user_id = \$8 and t.revoked_at is null and not \(\$9::jsonb @> p.scopes\) returning 1\)/,
    )
    expect(text).toMatch(/select id from upserted$/)
  })

  it('inserts a code that expires in SQL time', async () => {
    await insertCode({
      codeHash: 'c'.repeat(64),
      grantId: GRANT,
      clientId: CLIENT,
      redirectUri: 'https://client.example.test/cb',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      resource: RESOURCE,
      scopes: ['cybond.read', 'cybond.write'],
      familyId: FAMILY,
    })
    const { text, params } = only()
    expect(text).toMatch(
      /^insert into oauth_codes .* now\(\) \+ \$9::int \* interval '1 second'\)$/,
    )
    expect(params.at(-1)).toBe(CODE_TTL_SECONDS)
    expect(params[6]).toBe('["cybond.read","cybond.write"]')
  })

  it('reads a code with its grant state and the plan, or null', async () => {
    const row = {
      grant_id: GRANT,
      user_id: USER,
      client_id: CLIENT,
      redirect_uri: 'https://client.example.test/cb',
      code_challenge: 'x',
      resource: RESOURCE,
      scopes: ['cybond.read'],
      used: false,
      expired: false,
      grant_live: true,
      plan: 'pro',
    }
    client.rows.push([row])
    expect(await findCode('h')).toEqual({
      grantId: GRANT,
      userId: USER,
      clientId: CLIENT,
      redirectUri: 'https://client.example.test/cb',
      codeChallenge: 'x',
      resource: RESOURCE,
      scopes: ['cybond.read'],
      used: false,
      expired: false,
      grantLive: true,
      plan: 'pro',
    })
    expect(await findCode('h')).toBeNull()
    const [first] = sent()
    expect(first!.text).toMatch(
      /c.used_at is not null as used, c.expires_at <= now\(\) as expired, g.revoked_at is null as grant_live, u.plan/,
    )
    expect(first!.text).toMatch(
      /join oauth_grants g on g.id = c.grant_id join users u on u.id = g.user_id where c.code_hash = \$1$/,
    )
  })

  it('spends a code only while unused and unexpired', async () => {
    client.rows.push([{ family_id: FAMILY }])
    expect(await spendCode('h')).toBe(true)
    expect(await spendCode('h')).toBe(false)
    expect(sent()[0]!.text).toBe(
      'update oauth_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > now() returning family_id',
    )
  })

  it('redeems and issues the pair in ONE statement, the insert joined to a live grant', async () => {
    client.rows.push(
      [{ spent: 1, issued: 2 }],
      [{ spent: 1, issued: 0 }],
      [{ spent: 0, issued: 0 }],
    )
    expect(await redeemCode('h', PAIR)).toEqual({ spent: true, issued: true })
    expect(await redeemCode('h', PAIR)).toEqual({ spent: true, issued: false })
    expect(await redeemCode('h', PAIR)).toEqual({ spent: false, issued: false })
    const { text, params } = sent()[0]!
    expect(text).toMatch(
      /^with spent as \(update oauth_codes set used_at = now\(\) where code_hash = \$1 and used_at is null and expires_at > now\(\) returning/,
    )
    expect(text).toMatch(
      /insert into oauth_tokens .* from spent join oauth_grants g on g.id = spent.grant_id and g.revoked_at is null cross join \(values/,
    )
    expect(params).toEqual([
      'h',
      FAMILY_TTL_SECONDS,
      PAIR.accessId,
      PAIR.accessHash,
      ACCESS_TOKEN_TTL_SECONDS,
      PAIR.refreshId,
      PAIR.refreshHash,
      REFRESH_TOKEN_TTL_SECONDS,
    ])
  })

  it('revokes the family of a code that was already used, marked code_replay', async () => {
    client.rows.push([{ id: 'x' }, { id: 'y' }])
    expect(await revokeCodeFamily('h')).toBe(2)
    expect(only().text).toBe(
      "update oauth_tokens set revoked_at = now(), revoked_reason = 'code_replay' where family_id = (select family_id from oauth_codes where code_hash = $1 and used_at is not null) and revoked_at is null returning id",
    )
  })
})

describe('refresh tokens', () => {
  it('reads a refresh token with its liveness, grant state and plan, or null', async () => {
    client.rows.push([
      {
        user_id: USER,
        grant_id: GRANT,
        client_id: CLIENT,
        scopes: ['cybond.read'],
        resource: RESOURCE,
        revoked_reason: 'rotated',
        live: false,
        grant_live: true,
        plan: null,
      },
    ])
    expect(await findRefreshToken('h')).toEqual({
      userId: USER,
      grantId: GRANT,
      clientId: CLIENT,
      scopes: ['cybond.read'],
      resource: RESOURCE,
      revokedReason: 'rotated',
      live: false,
      grantLive: true,
      plan: null,
    })
    expect(await findRefreshToken('h')).toBeNull()
    const [first] = sent()
    expect(first!.text).toMatch(INTERSECTED_SCOPES)
    expect(first!.text).not.toMatch(/t\.scopes,/)
    expect(first!.text).toMatch(
      /\(t.revoked_at is null and t.expires_at > now\(\) and t.family_expires_at > now\(\)\) as live/,
    )
    expect(first!.text).toMatch(
      /join oauth_grants g on g.id = t.grant_id and g.user_id = t.user_id join users u on u.id = t.user_id where t.token_hash = \$1 and t.kind = 'refresh'$/,
    )
  })

  it('rotates and issues in ONE statement, only for a live refresh token of this client and a live grant', async () => {
    client.rows.push([{ id: PAIR.accessId }, { id: PAIR.refreshId }], [])
    const input = { tokenHash: 'h', clientId: CLIENT, scopes: ['cybond.read'] as const, pair: PAIR }
    expect(await rotateRefreshToken(input)).toBe(true)
    expect(await rotateRefreshToken(input)).toBe(false)
    const { text, params } = sent()[0]!
    expect(text).toMatch(
      /^with rotated as \(update oauth_tokens t set revoked_at = now\(\), revoked_reason = 'rotated', replaced_by = \$1::uuid from oauth_grants g where t.token_hash = \$2 and t.kind = 'refresh' and t.client_id = \$3 and t.revoked_at is null and t.expires_at > now\(\) and t.family_expires_at > now\(\) and g.id = t.grant_id and g.user_id = t.user_id and g.revoked_at is null returning/,
    )
    expect(text).toMatch(
      /insert into oauth_tokens .* \$4::jsonb, r.resource, pair.expires_at, r.family_expires_at from rotated r cross join \(values/,
    )
    expect(params.slice(0, 4)).toEqual([PAIR.refreshId, 'h', CLIENT, '["cybond.read"]'])
  })

  it('revokes the whole family on reuse of a rotated token and names its owner', async () => {
    client.rows.push([{ user_id: USER, grant_id: GRANT, revoked: 2 }], [])
    expect(await revokeReusedFamily('h')).toEqual({ userId: USER, grantId: GRANT })
    expect(await revokeReusedFamily('h')).toBeNull()
    const { text } = sent()[0]!
    expect(text).toMatch(
      /where token_hash = \$1 and kind = 'refresh' and revoked_reason = 'rotated'/,
    )
    expect(text).toMatch(
      /set revoked_at = now\(\), revoked_reason = 'reuse' where family_id in \(select family_id from reused\) and revoked_at is null/,
    )
  })

  it('revokes the family of either token for RFC 7009, bound to the client', async () => {
    client.rows.push([{ id: 'x' }])
    expect(await revokeFamily('h', CLIENT)).toBe(1)
    const { text, params } = only()
    expect(text).toBe(
      "update oauth_tokens set revoked_at = now(), revoked_reason = 'client_revoked' where family_id = (select family_id from oauth_tokens where token_hash = $1 and client_id = $2) and revoked_at is null returning id",
    )
    expect(params).toEqual(['h', CLIENT])
  })
})

describe('the verifier query', () => {
  it('reads a live access token for this resource with a live grant of the same user, and the plan', async () => {
    client.rows.push([
      {
        token_id: 'token-row',
        user_id: USER,
        grant_id: GRANT,
        client_id: CLIENT,
        client_name: 'Store client',
        scopes: ['cybond.read'],
        plan: 'comped',
        time_zone: 'Europe/London',
        expires_at: STAMP,
      },
    ])
    expect(await findAccessToken('h', RESOURCE)).toEqual({
      tokenId: 'token-row',
      userId: USER,
      grantId: GRANT,
      clientId: CLIENT,
      clientName: 'Store client',
      scopes: ['cybond.read'],
      plan: 'comped',
      timeZone: 'Europe/London',
      expiresAt: new Date(STAMP),
    })
    expect(await findAccessToken('h', RESOURCE)).toBeNull()
    const { text, params } = sent()[0]!
    expect(text).toMatch(INTERSECTED_SCOPES)
    expect(text).not.toMatch(/t\.scopes,/)
    expect(text).toMatch(
      /join oauth_grants g on g.id = t.grant_id and g.user_id = t.user_id and g.revoked_at is null join users u on u.id = t.user_id where t.token_hash = \$1 and t.kind = 'access' and t.revoked_at is null and t.expires_at > now\(\) and t.family_expires_at > now\(\) and t.resource = \$2$/,
    )
    // Never past the family cap: the reported expiry is the earlier of the two.
    expect(text).toContain('least(t.expires_at, t.family_expires_at) as expires_at')
    expect(params).toEqual(['h', RESOURCE])
  })
})

describe('revokeConnection', () => {
  it('revokes the grant and its live tokens in one statement, bound to the user', async () => {
    client.rows.push([{ grants: 1 }], [{ grants: 0 }])
    expect(await revokeConnection(USER, GRANT)).toBe(true)
    expect(await revokeConnection(USER, GRANT)).toBe(false)
    const { text, params } = sent()[0]!
    expect(text).toMatch(
      /^with revoked_grant as \(update oauth_grants set revoked_at = now\(\) where id = \$1 and user_id = \$2 and revoked_at is null returning id\)/,
    )
    expect(text).toMatch(
      /set revoked_at = now\(\), revoked_reason = 'user_revoked' where grant_id in \(select id from revoked_grant\) and user_id = \$3 and revoked_at is null/,
    )
    expect(params).toEqual([GRANT, USER, USER])
  })

  it('answers not found for an id that is not a uuid, without a query', async () => {
    expect(await revokeConnection(USER, 'not-a-uuid')).toBe(false)
    expect(client.fn).not.toHaveBeenCalled()
  })
})

describe('sweep', () => {
  it('deletes in one statement with conservative, named retentions, and counts each table', async () => {
    client.rows.push([{ codes: 1, tokens: 2, grants: 3, clients: 4, audit: 5 }])
    expect(await sweep()).toEqual({ codes: 1, tokens: 2, grants: 3, clients: 4, audit: 5 })
    const { text, params } = only()
    expect(text).toMatch(
      /delete from oauth_codes where expires_at < now\(\) - \$1::int \* interval '1 second'/,
    )
    expect(text).toMatch(
      /delete from oauth_tokens where family_expires_at < now\(\) - \$2::int \* interval '1 second' or \(revoked_reason is distinct from 'rotated' and \(expires_at < now\(\) - \$3::int \* interval '1 second' or revoked_at < now\(\) - \$4::int \* interval '1 second'\)\)/,
    )
    expect(text).toMatch(/delete from oauth_grants where revoked_at < now\(\) - \$5::int/)
    expect(text).toMatch(
      /delete from oauth_clients c where c.created_at < now\(\) - \$6::int \* interval '1 second' and not exists \(select 1 from oauth_grants g where g.client_id = c.id\) and \(c.kind = 'dcr' or \(c.kind = 'cimd' and c.metadata_expires_at < now\(\) - \$7::int \* interval '1 second'\)\)/,
    )
    expect(text).toMatch(
      /delete from mcp_audit_log where created_at < now\(\) - \$8::int \* interval '1 second'/,
    )
    expect(text).toMatch(/\(select count\(\*\) from audit\)::int as audit$/)
    expect(params).toEqual([
      CODE_RETENTION_SECONDS,
      TOKEN_RETENTION_SECONDS,
      TOKEN_RETENTION_SECONDS,
      TOKEN_RETENTION_SECONDS,
      REVOKED_GRANT_RETENTION_SECONDS,
      UNUSED_CLIENT_SECONDS,
      STALE_CIMD_CLIENT_SECONDS,
      AUDIT_RETENTION_SECONDS,
    ])
  })

  it('uses the retention the design names', () => {
    expect(CODE_RETENTION_SECONDS).toBe(SECONDS_PER_DAY)
    expect(TOKEN_RETENTION_SECONDS).toBe(7 * SECONDS_PER_DAY)
    expect(REVOKED_GRANT_RETENTION_SECONDS).toBe(90 * SECONDS_PER_DAY)
    expect(UNUSED_CLIENT_SECONDS).toBe(SECONDS_PER_DAY)
    expect(STALE_CIMD_CLIENT_SECONDS).toBe(SECONDS_PER_DAY)
    expect(AUDIT_RETENTION_SECONDS).toBe(90 * SECONDS_PER_DAY)
    expect([CODE_TTL_SECONDS, ACCESS_TOKEN_TTL_SECONDS]).toEqual([60, 1800])
    expect([REFRESH_TOKEN_TTL_SECONDS, FAMILY_TTL_SECONDS]).toEqual([
      30 * SECONDS_PER_DAY,
      90 * SECONDS_PER_DAY,
    ])
  })
})

describe('grant last use', () => {
  it('stamps the live grant in one conditional statement, at most once per interval', async () => {
    client.rows.push([{ id: GRANT }], [])
    expect(await touchGrant(GRANT)).toBe(true)
    expect(await touchGrant(GRANT)).toBe(false)
    const [first] = sent()
    expect(first!.text).toBe(
      "update oauth_grants set last_used_at = now() where id = $1 and revoked_at is null and (last_used_at is null or last_used_at < now() - $2::int * interval '1 second') returning id",
    )
    expect(first!.params).toEqual([GRANT, GRANT_TOUCH_INTERVAL_SECONDS])
    expect(GRANT_TOUCH_INTERVAL_SECONDS).toBe(5 * 60)
  })
})

describe('the audit log', () => {
  const AUDIT_ID = '5e000000-0000-4000-8000-00000000005e'
  const EVENT = '6f000000-0000-4000-8000-00000000006f'

  it('reserves a row as error before the write, in one statement, and answers its id', async () => {
    client.rows.push([{ id: AUDIT_ID }])
    const reserved = await reserveAuditRow({
      userId: USER,
      grantId: GRANT,
      clientName: 'Store client',
      tool: 'create_event',
      action: 'event.create',
    })
    expect(reserved).toBe(AUDIT_ID)
    const { text, params } = only()
    expect(text).toBe(
      "insert into mcp_audit_log (user_id, grant_id, client_name, tool, action, outcome) values ($1, $2, $3, $4, $5, 'error') returning id",
    )
    expect(params).toEqual([USER, GRANT, 'Store client', 'create_event', 'event.create'])
  })

  it("finishes the user's own row with the outcome and the target id", async () => {
    await finishAuditRow({ id: AUDIT_ID, userId: USER, outcome: 'ok', targetId: EVENT })
    await finishAuditRow({ id: AUDIT_ID, userId: USER, outcome: 'refused', targetId: null })
    const [first, second] = sent()
    expect(first!.text).toBe(
      'update mcp_audit_log set outcome = $1, target_id = $2 where id = $3 and user_id = $4',
    )
    expect(first!.params).toEqual(['ok', EVENT, AUDIT_ID, USER])
    expect(second!.params).toEqual(['refused', null, AUDIT_ID, USER])
  })
})

describe('the Connected apps read', () => {
  const EVENT = '6f000000-0000-4000-8000-00000000006f'
  const LATER = '2026-12-09T11:00:00.123456+00:00'

  it("lists the user's live grants with their last audit rows, in one statement", async () => {
    client.rows.push([
      {
        id: GRANT,
        client_name: 'Store client',
        redirect_host: 'client.example.test',
        scopes: ['cybond.read', 'cybond.write'],
        created_at: STAMP,
        last_used_at: null,
        activity: [
          { tool: 'update_event', outcome: 'ok', target_id: EVENT, created_at: LATER },
          { tool: 'create_event', outcome: 'refused', target_id: null, created_at: STAMP },
        ],
      },
      {
        id: FAMILY,
        client_name: 'Other client',
        redirect_host: '127.0.0.1',
        scopes: ['cybond.read'],
        created_at: STAMP,
        last_used_at: LATER,
        activity: [],
      },
    ])
    expect(await listConnections(USER)).toEqual([
      {
        grantId: GRANT,
        clientName: 'Store client',
        redirectHost: 'client.example.test',
        scopes: ['cybond.read', 'cybond.write'],
        connectedAt: new Date(STAMP),
        lastUsedAt: null,
        activity: [
          { tool: 'update_event', outcome: 'ok', targetId: EVENT, at: new Date(LATER) },
          { tool: 'create_event', outcome: 'refused', targetId: null, at: new Date(STAMP) },
        ],
      },
      {
        grantId: FAMILY,
        clientName: 'Other client',
        redirectHost: '127.0.0.1',
        scopes: ['cybond.read'],
        connectedAt: new Date(STAMP),
        lastUsedAt: new Date(LATER),
        activity: [],
      },
    ])
    const { text, params } = only()
    // Audit rows are matched on the grant AND its user, newest first, capped.
    expect(text).toMatch(
      /from mcp_audit_log l where l.grant_id = g.id and l.user_id = g.user_id order by l.created_at desc, l.id desc limit \$1/,
    )
    expect(text).toMatch(
      /from oauth_grants g join oauth_clients c on c.id = g.client_id where g.user_id = \$2 and g.revoked_at is null order by g.created_at desc, g.id$/,
    )
    expect(params).toEqual([CONNECTION_ACTIVITY_LIMIT, USER])
    expect(CONNECTION_ACTIVITY_LIMIT).toBe(50)
  })

  it('answers an empty list when nothing is connected', async () => {
    expect(await listConnections(USER)).toEqual([])
  })
})

describe('keepFirstPartyClient (#841)', () => {
  it('keeps the built-in client’s row in one statement, made as new each time', async () => {
    client.rows.push([])
    await keepFirstPartyClient({
      id: 'first-party',
      kind: 'dcr',
      clientName: 'Own',
      redirectUris: ['https://own.example.test/cb'],
      clientUri: null,
      metadataExpiresAt: null,
    })
    const { text, params } = only()
    expect(text).toMatch(
      /^insert into oauth_clients \(id, kind, client_name, redirect_uris\) values \(\$1, 'dcr', \$2, \$3::jsonb\) on conflict \(id\) do update set client_name = excluded.client_name, redirect_uris = excluded.redirect_uris, created_at = now\(\)$/,
    )
    expect(params).toEqual(['first-party', 'Own', '["https://own.example.test/cb"]'])
  })
})
