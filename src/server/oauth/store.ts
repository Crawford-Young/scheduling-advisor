import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import type { UserPlan } from '@/lib/plan'
import type { ToolOutcome } from '@/server/mcp/tool'
import type { OAuthScope } from './config'
import { mintDcrClientId } from './crypto'

// The OAuth authorization server's SQL (cybond-specs#37,
// docs/agents/mcp-oauth.md). A PLAIN server-only module, never 'use server'
// and never client-reachable. neon-http has no transactions, so EVERY function
// here is ONE statement, atomic on its own: a multi-row change is a
// conditional UPDATE … RETURNING, or one statement of data-modifying CTEs.
// Secrets arrive already hashed (`hashSecret`); the plaintext never reaches
// this module. Every expiry is computed in SQL from the database clock.
// Statement shapes: store.test.ts; behaviour on Postgres:
// tests/integration/oauth-store.pg.test.ts.

const SECONDS_PER_MINUTE = 60
const SECONDS_PER_DAY = 86_400

/** An authorization code lives 60 s and is single use. */
export const CODE_TTL_SECONDS = SECONDS_PER_MINUTE
export const ACCESS_TOKEN_TTL_SECONDS = 30 * SECONDS_PER_MINUTE
/** Idle life of a refresh token: each rotation starts a new one. */
export const REFRESH_TOKEN_TTL_SECONDS = 30 * SECONDS_PER_DAY
/** Absolute cap of a token family, set at first issue and carried on every rotation. */
export const FAMILY_TTL_SECONDS = 90 * SECONDS_PER_DAY

/** Codes are kept a day past expiry, so a late replay still finds its family to revoke. */
export const CODE_RETENTION_SECONDS = SECONDS_PER_DAY
/** Dead tokens are kept a week past expiry or revocation. Rotated ones: see `sweep`. */
export const TOKEN_RETENTION_SECONDS = 7 * SECONDS_PER_DAY
/** A revoked connection stays listed (and its audit rows linked) this long. */
export const REVOKED_GRANT_RETENTION_SECONDS = 90 * SECONDS_PER_DAY
/** A client (DCR or CIMD) with no grant at all, made over a day ago, may be removed. */
export const UNUSED_CLIENT_SECONDS = SECONDS_PER_DAY
/** ...a CIMD one only once its metadata has been stale this long too. */
export const STALE_CIMD_CLIENT_SECONDS = SECONDS_PER_DAY
/** MCP audit rows are kept this long (design §4). */
export const AUDIT_RETENTION_SECONDS = 90 * SECONDS_PER_DAY
/** A grant's `last_used_at` moves at most this often: the stamp is self-throttling. */
export const GRANT_TOUCH_INTERVAL_SECONDS = 5 * SECONDS_PER_MINUTE
/** Audit rows shown per connection in Settings. */
export const CONNECTION_ACTIVITY_LIMIT = 50

const grantIdSchema = z.uuid()

export type OAuthClientKind = 'dcr' | 'cimd'

export interface OAuthClient {
  readonly id: string
  readonly kind: OAuthClientKind
  readonly clientName: string
  readonly redirectUris: readonly string[]
  readonly clientUri: string | null
  /** CIMD only: until when the fetched metadata may be reused. */
  readonly metadataExpiresAt: Date | null
}

export interface ClientMetadata {
  readonly clientName: string
  readonly redirectUris: readonly string[]
  readonly clientUri: string | null
}

export interface CimdClientInput extends ClientMetadata {
  /** The metadata document's https URL, compared exactly. */
  readonly id: string
  /** How long the fetched metadata may be reused. */
  readonly cacheSeconds: number
}

export interface GrantInput {
  readonly userId: string
  readonly clientId: string
  /** The client's name as the user approved it. */
  readonly clientName: string
  readonly redirectHost: string
  readonly scopes: readonly OAuthScope[]
}

export interface CodeInsert {
  readonly codeHash: string
  readonly grantId: string
  readonly clientId: string
  readonly redirectUri: string
  readonly codeChallenge: string
  readonly resource: string
  readonly scopes: readonly OAuthScope[]
  /** Chosen in code; every token minted from this code inherits it. */
  readonly familyId: string
}

export interface CodeRecord {
  readonly grantId: string
  readonly userId: string
  readonly clientId: string
  readonly redirectUri: string
  readonly codeChallenge: string
  readonly resource: string
  readonly scopes: readonly OAuthScope[]
  readonly used: boolean
  readonly expired: boolean
  readonly grantLive: boolean
  readonly plan: UserPlan
}

/** A new access + refresh pair: ids and hashes chosen in code before the statement. */
export interface NewTokenPair {
  readonly accessId: string
  readonly accessHash: string
  readonly refreshId: string
  readonly refreshHash: string
}

export interface RedeemOutcome {
  /** This statement spent the code (false: already used, expired or unknown). */
  readonly spent: boolean
  /** The pair was inserted (false when spent but the grant was revoked meanwhile). */
  readonly issued: boolean
}

export interface RefreshRecord {
  readonly userId: string
  readonly grantId: string
  readonly clientId: string
  readonly scopes: readonly OAuthScope[]
  readonly resource: string
  readonly revokedReason: string | null
  /** Not revoked, not idle-expired, family not past its cap. */
  readonly live: boolean
  readonly grantLive: boolean
  readonly plan: UserPlan
}

export interface RotateInput {
  readonly tokenHash: string
  readonly clientId: string
  /** The new pair's scopes: the old token's or narrower, never wider (the caller checks). */
  readonly scopes: readonly OAuthScope[]
  readonly pair: NewTokenPair
}

export interface FamilyOwner {
  readonly userId: string
  readonly grantId: string
}

export interface AccessTokenRecord {
  /** The token's row id: the per-token rate-limit key, never the secret or its hash. */
  readonly tokenId: string
  readonly userId: string
  readonly grantId: string
  readonly clientId: string
  /** The name the user approved (the grant's snapshot). */
  readonly clientName: string
  readonly scopes: readonly OAuthScope[]
  readonly plan: UserPlan
  /** The stored `users.timezone`, as is. */
  readonly timeZone: string
  readonly expiresAt: Date
}

export interface SweepCounts {
  readonly codes: number
  readonly tokens: number
  readonly grants: number
  readonly clients: number
  readonly audit: number
}

/** An MCP write's audit row as `reserveAuditRow` opens it, before the write runs. */
export interface AuditReservation {
  readonly userId: string
  readonly grantId: string
  /** The grant's client name snapshot, so the row outlives its grant. */
  readonly clientName: string
  readonly tool: string
  /** Server-built fixed vocabulary, never caller text. */
  readonly action: string
}

/** How the write an audit row was opened for ended. */
export interface AuditFinish {
  readonly id: string
  readonly userId: string
  readonly outcome: ToolOutcome
  /** The event the write named or made, or null when there is none. */
  readonly targetId: string | null
}

/** One MCP write as Settings lists it: no event title, only the id. */
export interface ConnectionActivity {
  readonly tool: string
  readonly outcome: ToolOutcome
  readonly targetId: string | null
  readonly at: Date
}

/** One live grant: one "Connected apps" row. */
export interface Connection {
  readonly grantId: string
  /** The name the user approved (the grant's snapshot). */
  readonly clientName: string
  readonly redirectHost: string
  readonly scopes: readonly OAuthScope[]
  readonly connectedAt: Date
  readonly lastUsedAt: Date | null
  /** The last `CONNECTION_ACTIVITY_LIMIT` audit rows, newest first. */
  readonly activity: readonly ConnectionActivity[]
}

interface ActivityRow {
  readonly tool: string
  readonly outcome: ToolOutcome
  readonly target_id: string | null
  readonly created_at: string
}

interface ConnectionRow {
  readonly id: string
  readonly client_name: string
  readonly redirect_host: string
  readonly scopes: readonly OAuthScope[]
  readonly created_at: string
  readonly last_used_at: string | null
  readonly activity: readonly ActivityRow[]
}

interface ClientRow {
  readonly id: string
  readonly kind: OAuthClientKind
  readonly client_name: string
  readonly redirect_uris: readonly string[]
  readonly client_uri: string | null
  readonly metadata_expires_at: string | null
}

interface CodeRow {
  readonly grant_id: string
  readonly user_id: string
  readonly client_id: string
  readonly redirect_uri: string
  readonly code_challenge: string
  readonly resource: string
  readonly scopes: readonly OAuthScope[]
  readonly used: boolean
  readonly expired: boolean
  readonly grant_live: boolean
  readonly plan: UserPlan
}

interface RefreshRow {
  readonly user_id: string
  readonly grant_id: string
  readonly client_id: string
  readonly scopes: readonly OAuthScope[]
  readonly resource: string
  readonly revoked_reason: string | null
  readonly live: boolean
  readonly grant_live: boolean
  readonly plan: UserPlan
}

interface AccessRow {
  readonly token_id: string
  readonly user_id: string
  readonly grant_id: string
  readonly client_id: string
  readonly client_name: string
  readonly scopes: readonly OAuthScope[]
  readonly plan: UserPlan
  readonly time_zone: string
  readonly expires_at: string
}

/** `now()` moved by a whole number of seconds, in SQL. */
function fromNow(seconds: number): SQL {
  return sql`now() + ${seconds}::int * interval '1 second'`
}

function agoNow(seconds: number): SQL {
  return sql`now() - ${seconds}::int * interval '1 second'`
}

function jsonb(value: readonly string[]): SQL {
  return sql`${JSON.stringify(value)}::jsonb`
}

/** The pair as a VALUES list, each row with its own expiry. */
function pairValues(pair: NewTokenPair): SQL {
  return sql`(VALUES
    (${pair.accessId}::uuid, ${pair.accessHash}, 'access', ${fromNow(ACCESS_TOKEN_TTL_SECONDS)}),
    (${pair.refreshId}::uuid, ${pair.refreshHash}, 'refresh', ${fromNow(REFRESH_TOKEN_TTL_SECONDS)})
  ) AS pair(id, token_hash, kind, expires_at)`
}

async function rowsOf<Row>(statement: SQL): Promise<Row[]> {
  const result = await db.execute(statement)
  return result.rows as Row[]
}

/**
 * `t.scopes AS scopes`, cut to those its grant `g` still holds, in the
 * token's order: defence in depth should a family outlive a narrowing.
 */
const GRANTED_TOKEN_SCOPES = sql.raw(`(
  SELECT coalesce(jsonb_agg(s.scope ORDER BY s.ord), '[]'::jsonb)
  FROM jsonb_array_elements_text(t.scopes) WITH ORDINALITY AS s(scope, ord)
  WHERE g.scopes @> jsonb_build_array(s.scope)
) AS scopes`)

const CLIENT_COLUMNS = sql.raw(
  'id, kind, client_name, redirect_uris, client_uri, metadata_expires_at',
)

function toClient(row: ClientRow): OAuthClient {
  return {
    id: row.id,
    kind: row.kind,
    clientName: row.client_name,
    redirectUris: row.redirect_uris,
    clientUri: row.client_uri,
    metadataExpiresAt: row.metadata_expires_at === null ? null : new Date(row.metadata_expires_at),
  }
}

export async function findClient(id: string): Promise<OAuthClient | null> {
  const [row] = await rowsOf<ClientRow>(
    sql`SELECT ${CLIENT_COLUMNS} FROM oauth_clients WHERE id = ${id}`,
  )
  return row ? toClient(row) : null
}

/** Stores freshly fetched CIMD metadata under its URL, a first fetch or a refresh. */
export async function upsertCimdClient(input: CimdClientInput): Promise<OAuthClient> {
  const [row] = await rowsOf<ClientRow>(sql`
    INSERT INTO oauth_clients
      (id, kind, client_name, redirect_uris, client_uri, metadata_fetched_at, metadata_expires_at)
    VALUES (${input.id}, 'cimd', ${input.clientName}, ${jsonb(input.redirectUris)},
      ${input.clientUri}, now(), ${fromNow(input.cacheSeconds)})
    ON CONFLICT (id) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      redirect_uris = EXCLUDED.redirect_uris,
      client_uri = EXCLUDED.client_uri,
      metadata_fetched_at = EXCLUDED.metadata_fetched_at,
      metadata_expires_at = EXCLUDED.metadata_expires_at
    RETURNING ${CLIENT_COLUMNS}`)
  if (!row) throw new Error('CIMD client upsert returned no row')
  return toClient(row)
}

/** Registers a public DCR client under a fresh `dcr_` id. It grants nothing on its own. */
export async function insertDcrClient(input: ClientMetadata): Promise<OAuthClient> {
  const [row] = await rowsOf<ClientRow>(sql`
    INSERT INTO oauth_clients (id, kind, client_name, redirect_uris, client_uri)
    VALUES (${mintDcrClientId()}, 'dcr', ${input.clientName}, ${jsonb(input.redirectUris)},
      ${input.clientUri})
    RETURNING ${CLIENT_COLUMNS}`)
  if (!row) throw new Error('DCR client insert returned no row')
  return toClient(row)
}

/**
 * The row a built-in client's grants point at (first-party-clients.ts), written
 * at each approval. Only the foreign key reads it: the client itself is
 * answered from code. Its age starts again each time, so a `sweep` running
 * alongside leaves it for the grant that follows.
 */
export async function keepFirstPartyClient(client: OAuthClient): Promise<void> {
  await rowsOf(sql`
    INSERT INTO oauth_clients (id, kind, client_name, redirect_uris)
    VALUES (${client.id}, 'dcr', ${client.clientName}, ${jsonb(client.redirectUris)})
    ON CONFLICT (id) DO UPDATE SET
      client_name = EXCLUDED.client_name,
      redirect_uris = EXCLUDED.redirect_uris,
      created_at = now()`)
}

/**
 * The consent's grant: the user's ONE live connection to this client, made or
 * updated. The partial unique index `oauth_grants_user_client_live` is the
 * conflict target, so concurrent approvals end in one live row, and a
 * reconnect after a revoke (the old row no longer live) makes a new one. A
 * re-consent that narrows the scopes (the new set does not hold every old
 * one) revokes the grant's live tokens in the same statement
 * (`user_revoked`), so no family keeps the wider scopes; the client asks again.
 */
export async function upsertGrant(input: GrantInput): Promise<string> {
  const scopes = jsonb(input.scopes)
  const [row] = await rowsOf<{ readonly id: string }>(sql`
    WITH prior AS (
      SELECT id, scopes FROM oauth_grants
      WHERE user_id = ${input.userId} AND client_id = ${input.clientId} AND revoked_at IS NULL
    ), upserted AS (
      INSERT INTO oauth_grants (user_id, client_id, client_name_snapshot, redirect_host, scopes)
      VALUES (${input.userId}, ${input.clientId}, ${input.clientName}, ${input.redirectHost},
        ${scopes})
      ON CONFLICT (user_id, client_id) WHERE revoked_at IS NULL DO UPDATE SET
        scopes = EXCLUDED.scopes,
        client_name_snapshot = EXCLUDED.client_name_snapshot,
        redirect_host = EXCLUDED.redirect_host
      RETURNING id
    ), narrowed AS (
      UPDATE oauth_tokens t SET revoked_at = now(), revoked_reason = 'user_revoked'
      FROM prior p
      WHERE t.grant_id = p.id AND t.user_id = ${input.userId} AND t.revoked_at IS NULL
        AND NOT (${scopes} @> p.scopes)
      RETURNING 1
    )
    SELECT id FROM upserted`)
  return row!.id
}

export async function insertCode(input: CodeInsert): Promise<void> {
  await db.execute(sql`
    INSERT INTO oauth_codes (code_hash, grant_id, client_id, redirect_uri, code_challenge,
      resource, scopes, family_id, expires_at)
    VALUES (${input.codeHash}, ${input.grantId}, ${input.clientId}, ${input.redirectUri},
      ${input.codeChallenge}, ${input.resource}, ${jsonb(input.scopes)}, ${input.familyId}::uuid,
      ${fromNow(CODE_TTL_SECONDS)})`)
}

/** A code with its grant's state and the user's plan, read once; it spends nothing. */
export async function findCode(codeHash: string): Promise<CodeRecord | null> {
  const [row] = await rowsOf<CodeRow>(sql`
    SELECT c.grant_id, g.user_id, c.client_id, c.redirect_uri, c.code_challenge, c.resource,
      c.scopes, c.used_at IS NOT NULL AS used, c.expires_at <= now() AS expired,
      g.revoked_at IS NULL AS grant_live, u.plan
    FROM oauth_codes c
    JOIN oauth_grants g ON g.id = c.grant_id
    JOIN users u ON u.id = g.user_id
    WHERE c.code_hash = ${codeHash}`)
  if (!row) return null
  return {
    grantId: row.grant_id,
    userId: row.user_id,
    clientId: row.client_id,
    redirectUri: row.redirect_uri,
    codeChallenge: row.code_challenge,
    resource: row.resource,
    scopes: row.scopes,
    used: row.used,
    expired: row.expired,
    grantLive: row.grant_live,
    plan: row.plan,
  }
}

/** Spends a code without issuing anything (a failed exchange). True if this call spent it. */
export async function spendCode(codeHash: string): Promise<boolean> {
  const rows = await rowsOf<{ readonly family_id: string }>(sql`
    UPDATE oauth_codes SET used_at = now()
    WHERE code_hash = ${codeHash} AND used_at IS NULL AND expires_at > now()
    RETURNING family_id`)
  return rows.length > 0
}

/**
 * Spends the code AND issues its pair in ONE statement, so the two can never
 * come apart: a concurrent redeem or replay that sees the code used also sees
 * the pair (both commit together), and the family revoke a replay runs then
 * reaches it. A losing redeem cannot run its revoke before the winner's pair
 * exists. The pair is inserted only while the grant is live; the code is
 * spent either way.
 */
export async function redeemCode(codeHash: string, pair: NewTokenPair): Promise<RedeemOutcome> {
  const [row] = await rowsOf<{ readonly spent: number; readonly issued: number }>(sql`
    WITH spent AS (
      UPDATE oauth_codes SET used_at = now()
      WHERE code_hash = ${codeHash} AND used_at IS NULL AND expires_at > now()
      RETURNING grant_id, client_id, family_id, scopes, resource
    ), issued AS (
      INSERT INTO oauth_tokens (id, token_hash, kind, grant_id, user_id, client_id, family_id,
        scopes, resource, expires_at, family_expires_at)
      SELECT pair.id, pair.token_hash, pair.kind, spent.grant_id, g.user_id, spent.client_id,
        spent.family_id, spent.scopes, spent.resource, pair.expires_at,
        ${fromNow(FAMILY_TTL_SECONDS)}
      FROM spent
      JOIN oauth_grants g ON g.id = spent.grant_id AND g.revoked_at IS NULL
      CROSS JOIN ${pairValues(pair)}
      RETURNING id
    )
    SELECT (SELECT count(*) FROM spent)::int AS spent, (SELECT count(*) FROM issued)::int AS issued`)
  return { spent: row!.spent > 0, issued: row!.issued === 2 }
}

/**
 * A used code came back: revokes every live token of the family minted from
 * it (`code_replay`). Idempotent. Answers how many tokens it revoked.
 */
export async function revokeCodeFamily(codeHash: string): Promise<number> {
  const rows = await rowsOf<{ readonly id: string }>(sql`
    UPDATE oauth_tokens SET revoked_at = now(), revoked_reason = 'code_replay'
    WHERE family_id = (
      SELECT family_id FROM oauth_codes WHERE code_hash = ${codeHash} AND used_at IS NOT NULL
    ) AND revoked_at IS NULL
    RETURNING id`)
  return rows.length
}

/** A refresh token with its state, its grant's state and the user's plan, read once; it spends nothing. */
export async function findRefreshToken(tokenHash: string): Promise<RefreshRecord | null> {
  const [row] = await rowsOf<RefreshRow>(sql`
    SELECT t.user_id, t.grant_id, t.client_id, ${GRANTED_TOKEN_SCOPES}, t.resource,
      t.revoked_reason,
      (t.revoked_at IS NULL AND t.expires_at > now() AND t.family_expires_at > now()) AS live,
      g.revoked_at IS NULL AS grant_live, u.plan
    FROM oauth_tokens t
    JOIN oauth_grants g ON g.id = t.grant_id AND g.user_id = t.user_id
    JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ${tokenHash} AND t.kind = 'refresh'`)
  if (!row) return null
  return {
    userId: row.user_id,
    grantId: row.grant_id,
    clientId: row.client_id,
    scopes: row.scopes,
    resource: row.resource,
    revokedReason: row.revoked_reason,
    live: row.live,
    grantLive: row.grant_live,
    plan: row.plan,
  }
}

/**
 * Rotates a refresh token AND issues the new pair in ONE statement: the old
 * row is marked `rotated` with `replaced_by` naming the new refresh id, and
 * the pair inherits its family and `family_expires_at`. Only a live refresh
 * token of this client under a live grant of the same user rotates. Both or
 * neither: a failure leaves the old token as it was and no new one, and a
 * concurrent reuse that sees the rotation also sees the new pair. True when
 * the pair was issued.
 */
export async function rotateRefreshToken(input: RotateInput): Promise<boolean> {
  const rows = await rowsOf<{ readonly id: string }>(sql`
    WITH rotated AS (
      UPDATE oauth_tokens t
      SET revoked_at = now(), revoked_reason = 'rotated', replaced_by = ${input.pair.refreshId}::uuid
      FROM oauth_grants g
      WHERE t.token_hash = ${input.tokenHash} AND t.kind = 'refresh' AND t.client_id = ${input.clientId}
        AND t.revoked_at IS NULL AND t.expires_at > now() AND t.family_expires_at > now()
        AND g.id = t.grant_id AND g.user_id = t.user_id AND g.revoked_at IS NULL
      RETURNING t.grant_id, t.user_id, t.client_id, t.family_id, t.resource, t.family_expires_at
    )
    INSERT INTO oauth_tokens (id, token_hash, kind, grant_id, user_id, client_id, family_id,
      scopes, resource, expires_at, family_expires_at)
    SELECT pair.id, pair.token_hash, pair.kind, r.grant_id, r.user_id, r.client_id, r.family_id,
      ${jsonb(input.scopes)}, r.resource, pair.expires_at, r.family_expires_at
    FROM rotated r CROSS JOIN ${pairValues(input.pair)}
    RETURNING id`)
  return rows.length === 2
}

/**
 * A rotated refresh token came back: revokes the whole family (`reuse`) and
 * names its owner for the log. Null when the token was never rotated.
 */
export async function revokeReusedFamily(tokenHash: string): Promise<FamilyOwner | null> {
  const [row] = await rowsOf<{ readonly user_id: string; readonly grant_id: string }>(sql`
    WITH reused AS (
      SELECT family_id, user_id, grant_id FROM oauth_tokens
      WHERE token_hash = ${tokenHash} AND kind = 'refresh' AND revoked_reason = 'rotated'
    ), revoked AS (
      UPDATE oauth_tokens SET revoked_at = now(), revoked_reason = 'reuse'
      WHERE family_id IN (SELECT family_id FROM reused) AND revoked_at IS NULL
      RETURNING id
    )
    SELECT user_id, grant_id, (SELECT count(*) FROM revoked)::int AS revoked FROM reused`)
  return row ? { userId: row.user_id, grantId: row.grant_id } : null
}

/**
 * RFC 7009: either token of a family, presented by its own client, revokes the
 * whole family (`client_revoked`). An unknown token changes nothing. The grant
 * stays; the user ends it in Settings.
 */
export async function revokeFamily(tokenHash: string, clientId: string): Promise<number> {
  const rows = await rowsOf<{ readonly id: string }>(sql`
    UPDATE oauth_tokens SET revoked_at = now(), revoked_reason = 'client_revoked'
    WHERE family_id = (
      SELECT family_id FROM oauth_tokens WHERE token_hash = ${tokenHash} AND client_id = ${clientId}
    ) AND revoked_at IS NULL
    RETURNING id`)
  return rows.length
}

/**
 * The `/api/mcp` verifier's one query: a live access token for this resource,
 * inside its family's 90-day cap, under a live grant of the SAME user, with
 * that user's plan. Null otherwise. Its expiry is the earlier of its own and
 * the cap's: a token rotated just before the cap never outlives it.
 */
export async function findAccessToken(
  tokenHash: string,
  resource: string,
): Promise<AccessTokenRecord | null> {
  const [row] = await rowsOf<AccessRow>(sql`
    SELECT t.id AS token_id, t.user_id, t.grant_id, t.client_id,
      g.client_name_snapshot AS client_name, ${GRANTED_TOKEN_SCOPES},
      u.plan, u.timezone AS time_zone, least(t.expires_at, t.family_expires_at) AS expires_at
    FROM oauth_tokens t
    JOIN oauth_grants g ON g.id = t.grant_id AND g.user_id = t.user_id AND g.revoked_at IS NULL
    JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ${tokenHash} AND t.kind = 'access' AND t.revoked_at IS NULL
      AND t.expires_at > now() AND t.family_expires_at > now() AND t.resource = ${resource}`)
  if (!row) return null
  return {
    tokenId: row.token_id,
    userId: row.user_id,
    grantId: row.grant_id,
    clientId: row.client_id,
    clientName: row.client_name,
    scopes: row.scopes,
    plan: row.plan,
    timeZone: row.time_zone,
    expiresAt: new Date(row.expires_at),
  }
}

/**
 * Settings → Disconnect: revokes the user's own live grant and every live
 * token under it (`user_revoked`) in one statement. False ("Not found") for a
 * grant that is another user's, already revoked, unknown or not a uuid; such
 * a call changes nothing. `userId` must come from `auth()`.
 */
export async function revokeConnection(userId: string, grantId: string): Promise<boolean> {
  if (!grantIdSchema.safeParse(grantId).success) return false
  const [row] = await rowsOf<{ readonly grants: number }>(sql`
    WITH revoked_grant AS (
      UPDATE oauth_grants SET revoked_at = now()
      WHERE id = ${grantId} AND user_id = ${userId} AND revoked_at IS NULL
      RETURNING id
    ), revoked_tokens AS (
      UPDATE oauth_tokens SET revoked_at = now(), revoked_reason = 'user_revoked'
      WHERE grant_id IN (SELECT id FROM revoked_grant) AND user_id = ${userId}
        AND revoked_at IS NULL
      RETURNING id
    )
    SELECT (SELECT count(*) FROM revoked_grant)::int AS grants`)
  return row!.grants > 0
}

/**
 * Settings → Connected apps: the user's live grants, newest first, each with
 * its last `CONNECTION_ACTIVITY_LIMIT` audit rows (newest first). One
 * statement. Audit rows are matched on the grant AND its user. Each grant's
 * rows come off `mcp_audit_grant_created_idx` (`grant_id, created_at, id`)
 * read backward, which is this ORDER BY as it stands, so the LIMIT stops the
 * scan with no sort; the user id is a filter on top. `userId` must come from
 * `auth()`.
 */
export async function listConnections(userId: string): Promise<Connection[]> {
  const rows = await rowsOf<ConnectionRow>(sql`
    SELECT g.id, g.client_name_snapshot AS client_name, g.redirect_host, g.scopes,
      g.created_at, g.last_used_at,
      COALESCE((
        SELECT json_agg(json_build_object('tool', a.tool, 'outcome', a.outcome,
          'target_id', a.target_id, 'created_at', a.created_at)
          ORDER BY a.created_at DESC, a.id DESC)
        FROM (
          SELECT l.id, l.tool, l.outcome, l.target_id, l.created_at
          FROM mcp_audit_log l
          WHERE l.grant_id = g.id AND l.user_id = g.user_id
          ORDER BY l.created_at DESC, l.id DESC
          LIMIT ${CONNECTION_ACTIVITY_LIMIT}
        ) a
      ), '[]'::json) AS activity
    FROM oauth_grants g
    JOIN oauth_clients c ON c.id = g.client_id
    WHERE g.user_id = ${userId} AND g.revoked_at IS NULL
    ORDER BY g.created_at DESC, g.id`)
  return rows.map((row) => ({
    grantId: row.id,
    clientName: row.client_name,
    redirectHost: row.redirect_host,
    scopes: row.scopes,
    connectedAt: new Date(row.created_at),
    lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at),
    activity: row.activity.map((entry) => ({
      tool: entry.tool,
      outcome: entry.outcome,
      targetId: entry.target_id,
      at: new Date(entry.created_at),
    })),
  }))
}

/**
 * Stamps a live grant's `last_used_at` (Settings shows it), at most once per
 * `GRANT_TOUCH_INTERVAL_SECONDS`: one conditional UPDATE, so concurrent
 * requests need no flag. True when this call moved the stamp.
 */
export async function touchGrant(grantId: string): Promise<boolean> {
  const rows = await rowsOf<{ readonly id: string }>(sql`
    UPDATE oauth_grants SET last_used_at = now()
    WHERE id = ${grantId} AND revoked_at IS NULL
      AND (last_used_at IS NULL OR last_used_at < ${agoNow(GRANT_TOUCH_INTERVAL_SECONDS)})
    RETURNING id`)
  return rows.length > 0
}

/**
 * Opens an MCP write's audit row BEFORE the write, with the outcome `error`
 * until `finishAuditRow` says otherwise: a write whose row cannot be written
 * does not run (fail closed). Answers the row's id.
 */
export async function reserveAuditRow(input: AuditReservation): Promise<string> {
  const [row] = await rowsOf<{ readonly id: string }>(sql`
    INSERT INTO mcp_audit_log (user_id, grant_id, client_name, tool, action, outcome)
    VALUES (${input.userId}, ${input.grantId}, ${input.clientName}, ${input.tool},
      ${input.action}, 'error')
    RETURNING id`)
  return row!.id
}

/** Records how the write ended, and its event, on the user's own reserved row. */
export async function finishAuditRow(input: AuditFinish): Promise<void> {
  await db.execute(sql`
    UPDATE mcp_audit_log SET outcome = ${input.outcome}, target_id = ${input.targetId}
    WHERE id = ${input.id} AND user_id = ${input.userId}`)
}

/**
 * The daily clean-up, one statement. Codes go a day past expiry. A token
 * goes once its family is a week past its cap, or a week after it expired or
 * was revoked, EXCEPT a `rotated` refresh token: that row is what detects a
 * reuse, so it stays until its family is past its cap. Revoked grants go
 * after 90 days (their tokens and codes cascade). A client made over a day
 * ago with no grant row at all (live or revoked) goes: a DCR one at once, a
 * CIMD one once its metadata is a day stale. A grant committing while the
 * sweep runs is not in its snapshot: that narrow race remains (the grant can
 * be lost with its client, by its foreign key or the cascade), and the person
 * then approves again.
 * MCP audit rows go after 90 days.
 */
export async function sweep(): Promise<SweepCounts> {
  const [row] = await rowsOf<SweepCounts>(sql`
    WITH codes AS (
      DELETE FROM oauth_codes WHERE expires_at < ${agoNow(CODE_RETENTION_SECONDS)}
      RETURNING 1
    ), tokens AS (
      DELETE FROM oauth_tokens
      WHERE family_expires_at < ${agoNow(TOKEN_RETENTION_SECONDS)}
        OR (revoked_reason IS DISTINCT FROM 'rotated' AND (
          expires_at < ${agoNow(TOKEN_RETENTION_SECONDS)}
          OR revoked_at < ${agoNow(TOKEN_RETENTION_SECONDS)}))
      RETURNING 1
    ), grants AS (
      DELETE FROM oauth_grants WHERE revoked_at < ${agoNow(REVOKED_GRANT_RETENTION_SECONDS)}
      RETURNING 1
    ), clients AS (
      DELETE FROM oauth_clients c
      WHERE c.created_at < ${agoNow(UNUSED_CLIENT_SECONDS)}
        AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.id)
        AND (c.kind = 'dcr' OR (c.kind = 'cimd'
          AND c.metadata_expires_at < ${agoNow(STALE_CIMD_CLIENT_SECONDS)}))
      RETURNING 1
    ), audit AS (
      DELETE FROM mcp_audit_log WHERE created_at < ${agoNow(AUDIT_RETENTION_SECONDS)}
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM codes)::int AS codes, (SELECT count(*) FROM tokens)::int AS tokens,
      (SELECT count(*) FROM grants)::int AS grants, (SELECT count(*) FROM clients)::int AS clients,
      (SELECT count(*) FROM audit)::int AS audit`)
  return row!
}
