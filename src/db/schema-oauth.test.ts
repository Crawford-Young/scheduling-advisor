import { expectTypeOf } from 'vitest'
import { getTableName } from 'drizzle-orm'
import { getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core'
import { mcpAuditLog, oauthClients, oauthCodes, oauthGrants, oauthTokens, users } from '@/db/schema'
import type { ToolOutcome } from '@/server/mcp/tool'

// cybond-specs#37: the hosted MCP connector's OAuth authorization server
// (migration 0041_mcp_oauth). Cybond-issued secrets are stored only as SHA-256
// hashes; every instant is a timestamptz; every user_id cascades on account
// delete. tests/integration/oauth-schema.pg.test.ts proves the same rules on
// a real Postgres.

const TIMESTAMPTZ = 'timestamp with time zone'

function expectInstants(columns: readonly PgColumn[]): void {
  for (const column of columns) expect(column.getSQLType()).toBe(TIMESTAMPTZ)
}

function foreignKeysOf(table: PgTable): [string, string, PgTable, string][] {
  return getTableConfig(table)
    .foreignKeys.map((fk): [string, string, PgTable, string] => {
      const reference = fk.reference()
      return [
        reference.columns.map((column) => column.name).join(','),
        reference.foreignColumns.map((column) => column.name).join(','),
        reference.foreignTable,
        fk.onDelete ?? 'no action',
      ]
    })
    .sort((a, b) => a[0].localeCompare(b[0]))
}

function indexesOf(table: PgTable): [string, string[], boolean][] {
  return getTableConfig(table)
    .indexes.map((index): [string, string[], boolean] => [
      index.config.name!,
      index.config.columns.map((column) => (column as PgColumn).name),
      index.config.unique,
    ])
    .sort((a, b) => a[0].localeCompare(b[0]))
}

function checkNamesOf(table: PgTable): string[] {
  return getTableConfig(table)
    .checks.map((c) => c.name)
    .sort()
}

describe('oauthClients', () => {
  it('keys a client by its DCR id or CIMD URL and records the CIMD cache window', () => {
    expect(getTableName(oauthClients)).toBe('oauth_clients')
    expect(oauthClients.id.primary).toBe(true)
    expect(oauthClients.id.getSQLType()).toBe('text')
    expect(oauthClients.kind.notNull).toBe(true)
    expect(oauthClients.kind.enumValues).toEqual(['dcr', 'cimd'])
    expect(oauthClients.clientName.notNull).toBe(true)
    expect(oauthClients.redirectUris.notNull).toBe(true)
    expect(oauthClients.redirectUris.getSQLType()).toBe('jsonb')
    expect(oauthClients.clientUri.notNull).toBe(false)
    expect(oauthClients.metadataFetchedAt.notNull).toBe(false)
    expect(oauthClients.metadataExpiresAt.notNull).toBe(false)
    expect(oauthClients.createdAt.notNull).toBe(true)
    expect(oauthClients.createdAt.hasDefault).toBe(true)
    expectInstants([
      oauthClients.metadataFetchedAt,
      oauthClients.metadataExpiresAt,
      oauthClients.createdAt,
    ])
  })

  it('checks the kind, the kind against the id, and the id, name and redirect list bounds', () => {
    expect(checkNamesOf(oauthClients)).toEqual([
      'oauth_clients_client_name_length',
      'oauth_clients_id_length',
      'oauth_clients_kind_matches_id',
      'oauth_clients_kind_valid',
      'oauth_clients_redirect_uris_count',
    ])
  })

  it('indexes (kind, created_at) for the DCR sweep and references nothing', () => {
    expect(indexesOf(oauthClients)).toEqual([
      ['oauth_clients_kind_created_idx', ['kind', 'created_at'], false],
    ])
    expect(foreignKeysOf(oauthClients)).toEqual([])
  })
})

describe('oauthGrants', () => {
  it('is one connected app: the user, the client, what was approved and when', () => {
    expect(getTableName(oauthGrants)).toBe('oauth_grants')
    expect(oauthGrants.id.primary).toBe(true)
    expect(oauthGrants.id.getSQLType()).toBe('uuid')
    expect(oauthGrants.userId.notNull).toBe(true)
    expect(oauthGrants.clientId.notNull).toBe(true)
    expect(oauthGrants.clientNameSnapshot.notNull).toBe(true)
    expect(oauthGrants.redirectHost.notNull).toBe(true)
    expect(oauthGrants.scopes.notNull).toBe(true)
    expect(oauthGrants.scopes.getSQLType()).toBe('jsonb')
    expect(oauthGrants.createdAt.notNull).toBe(true)
    expect(oauthGrants.createdAt.hasDefault).toBe(true)
    expect(oauthGrants.lastUsedAt.notNull).toBe(false)
    expect(oauthGrants.revokedAt.notNull).toBe(false)
    expectInstants([oauthGrants.createdAt, oauthGrants.lastUsedAt, oauthGrants.revokedAt])
  })

  it('allows one live grant per (user, client) and indexes the user', () => {
    expect(indexesOf(oauthGrants)).toEqual([
      ['oauth_grants_user_client_live', ['user_id', 'client_id'], true],
      ['oauth_grants_user_idx', ['user_id'], false],
    ])
    const live = getTableConfig(oauthGrants).indexes.find(
      (index) => index.config.name === 'oauth_grants_user_client_live',
    )
    expect(live?.config.where).toBeDefined()
  })

  it('cascades with the user and with the client', () => {
    expect(foreignKeysOf(oauthGrants)).toEqual([
      ['client_id', 'id', oauthClients, 'cascade'],
      ['user_id', 'id', users, 'cascade'],
    ])
  })
})

describe('oauthCodes', () => {
  it('keys a code by its hash and carries what the token request must match', () => {
    expect(getTableName(oauthCodes)).toBe('oauth_codes')
    expect(oauthCodes.codeHash.primary).toBe(true)
    for (const column of [
      oauthCodes.grantId,
      oauthCodes.clientId,
      oauthCodes.redirectUri,
      oauthCodes.codeChallenge,
      oauthCodes.resource,
      oauthCodes.scopes,
      oauthCodes.familyId,
      oauthCodes.expiresAt,
    ]) {
      expect(column.notNull).toBe(true)
    }
    expect(oauthCodes.familyId.getSQLType()).toBe('uuid')
    expect(oauthCodes.familyId.hasDefault).toBe(false)
    expect(oauthCodes.usedAt.notNull).toBe(false)
    expectInstants([oauthCodes.expiresAt, oauthCodes.usedAt])
  })

  it('cascades with its grant and indexes expiry for the sweep', () => {
    expect(foreignKeysOf(oauthCodes)).toEqual([['grant_id', 'id', oauthGrants, 'cascade']])
    expect(indexesOf(oauthCodes)).toEqual([['oauth_codes_expires_idx', ['expires_at'], false]])
  })
})

describe('oauthTokens', () => {
  it('stores each token as a unique hash with an id chosen in code', () => {
    expect(getTableName(oauthTokens)).toBe('oauth_tokens')
    expect(oauthTokens.id.primary).toBe(true)
    expect(oauthTokens.id.hasDefault).toBe(false)
    expect(oauthTokens.tokenHash.notNull).toBe(true)
    expect(oauthTokens.tokenHash.isUnique).toBe(true)
    expect(oauthTokens.tokenHash.uniqueName).toBe('oauth_tokens_token_hash_unique')
  })

  it('carries the kind, the family, the binding and the revocation reason', () => {
    expect(oauthTokens.kind.notNull).toBe(true)
    expect(oauthTokens.kind.enumValues).toEqual(['access', 'refresh'])
    for (const column of [
      oauthTokens.grantId,
      oauthTokens.userId,
      oauthTokens.clientId,
      oauthTokens.familyId,
      oauthTokens.scopes,
      oauthTokens.resource,
      oauthTokens.expiresAt,
      oauthTokens.familyExpiresAt,
      oauthTokens.createdAt,
    ]) {
      expect(column.notNull).toBe(true)
    }
    expect(oauthTokens.revokedAt.notNull).toBe(false)
    expect(oauthTokens.revokedReason.notNull).toBe(false)
    expect(oauthTokens.revokedReason.enumValues).toEqual([
      'rotated',
      'reuse',
      'code_replay',
      'client_revoked',
      'user_revoked',
    ])
    expect(oauthTokens.replacedBy.notNull).toBe(false)
    expect(oauthTokens.replacedBy.getSQLType()).toBe('uuid')
    expect(oauthTokens.createdAt.hasDefault).toBe(true)
    expectInstants([
      oauthTokens.expiresAt,
      oauthTokens.familyExpiresAt,
      oauthTokens.revokedAt,
      oauthTokens.createdAt,
    ])
  })

  it('checks both enums in the database', () => {
    expect(checkNamesOf(oauthTokens)).toEqual([
      'oauth_tokens_kind_valid',
      'oauth_tokens_revoked_reason_valid',
    ])
  })

  it('cascades with its grant and its user; replaced_by is not a foreign key', () => {
    // The rotate UPDATE names the successor before the successor is inserted (§2.4).
    expect(foreignKeysOf(oauthTokens)).toEqual([
      ['grant_id', 'id', oauthGrants, 'cascade'],
      ['user_id', 'id', users, 'cascade'],
    ])
  })

  it('indexes the family, the grant and expiry', () => {
    expect(indexesOf(oauthTokens)).toEqual([
      ['oauth_tokens_expires_idx', ['expires_at'], false],
      ['oauth_tokens_family_idx', ['family_id'], false],
      ['oauth_tokens_grant_idx', ['grant_id'], false],
    ])
  })
})

describe('mcpAuditLog', () => {
  it('records who did what through which connection, and how it ended', () => {
    expect(getTableName(mcpAuditLog)).toBe('mcp_audit_log')
    expect(mcpAuditLog.id.primary).toBe(true)
    expect(mcpAuditLog.id.hasDefault).toBe(true)
    expect(mcpAuditLog.userId.notNull).toBe(true)
    expect(mcpAuditLog.grantId.notNull).toBe(false)
    expect(mcpAuditLog.clientName.notNull).toBe(true)
    expect(mcpAuditLog.tool.notNull).toBe(true)
    expect(mcpAuditLog.targetId.notNull).toBe(false)
    expect(mcpAuditLog.targetId.getSQLType()).toBe('uuid')
    expect(mcpAuditLog.action.notNull).toBe(true)
    expect(mcpAuditLog.outcome.notNull).toBe(true)
    expect(mcpAuditLog.createdAt.notNull).toBe(true)
    expect(mcpAuditLog.createdAt.hasDefault).toBe(true)
    expectInstants([mcpAuditLog.createdAt])
  })

  it('stores exactly the outcomes a tool call can end with', () => {
    expectTypeOf<(typeof mcpAuditLog.outcome.enumValues)[number]>().toEqualTypeOf<ToolOutcome>()
    expect(mcpAuditLog.outcome.enumValues).toEqual([
      'ok',
      'plan_inactive',
      'missing_scope',
      'write_blocked',
      'invalid_input',
      'refused',
      'error',
    ])
    expect(checkNamesOf(mcpAuditLog)).toEqual(['mcp_audit_log_outcome_valid'])
  })

  it('cascades with the user, keeps its rows when the grant goes, and indexes the user and the grant by time', () => {
    expect(foreignKeysOf(mcpAuditLog)).toEqual([
      ['grant_id', 'id', oauthGrants, 'set null'],
      ['user_id', 'id', users, 'cascade'],
    ])
    expect(indexesOf(mcpAuditLog)).toEqual([
      // Connected apps' last rows per grant (#337).
      ['mcp_audit_grant_created_idx', ['grant_id', 'created_at', 'id'], false],
      ['mcp_audit_user_created_idx', ['user_id', 'created_at'], false],
    ])
  })
})
