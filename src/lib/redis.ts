import { Redis } from '@upstash/redis'
import { Ratelimit } from '@upstash/ratelimit'
import { env } from '@/env'

export const redis = new Redis({
  url: env.UPSTASH_REDIS_REST_URL,
  token: env.UPSTASH_REDIS_REST_TOKEN,
})

export const ratelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(20, '10 s'),
  analytics: true,
})

// Promotion code redemption (cybond-specs#21): a few tries per user per
// quarter hour, so codes cannot be guessed at the shared limiter's pace. Its
// own key prefix keeps its windows apart from the shared limiter's.
export const redeemRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(5, '15 m'),
  prefix: 'ratelimit:promo-redeem',
  analytics: true,
})

// The Google Calendar actions (#407), each with its own prefix so its windows
// stay apart from the shared limiter's and from each other's: a burst of other
// actions never blocks a disconnect, and Sync now (up to 20 calendar syncs a
// press) stays few. Both fail open in their actions, with analytics off.

/** "Sync now", per user. */
export const googleSyncNowRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(6, '10 m'),
  prefix: 'ratelimit:google-sync-now',
  analytics: false,
})

/** Disconnect Google Calendar (and its retry), per user. */
export const googleDisconnectRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(10, '10 m'),
  prefix: 'ratelimit:google-disconnect',
  analytics: false,
})

// The MCP authorization server (cybond-specs#37, design §9). Each has its own
// prefix, so its windows stay apart from every other limiter's. The fail-open
// or fail-closed posture of each lives with its caller (src/server/oauth/limits.ts).

/** Code exchanges (and every other non-refresh grant) a minute from one IP. */
const OAUTH_CODE_EXCHANGES_PER_MINUTE = 30

/**
 * Token endpoint, code exchange, per IP: credential minting stays slow. Every
 * grant but an exact `refresh_token` spends it (fails closed in its seam).
 */
export const oauthTokenRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(OAUTH_CODE_EXCHANGES_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:oauth-token',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/**
 * Refreshes a minute from one IP. A hosted client refreshes every user's
 * 30-minute access token from one egress IP: this allows about 9,000 active
 * users behind it, where the code-exchange cap allowed about 900.
 */
const OAUTH_REFRESHES_PER_MINUTE = 300

/**
 * Token endpoint, refresh, per IP: its own, larger allowance, apart from code
 * exchange (fails closed in its seam).
 */
export const oauthRefreshRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(OAUTH_REFRESHES_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:oauth-refresh',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/** Revocation endpoint, per IP. */
export const oauthRevokeRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(30, '1 m'),
  prefix: 'ratelimit:oauth-revoke',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/** Dynamic client registration, per IP. */
export const oauthRegisterRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(10, '1 h'),
  prefix: 'ratelimit:oauth-register',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/** Outbound client metadata document fetches, per caller IP and per client id. */
export const cimdFetchRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(30, '1 h'),
  prefix: 'ratelimit:cimd-fetch',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/** The consent decision (approve or deny), per user (fails closed in its seam). */
export const oauthAuthorizeRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(20, '10 m'),
  prefix: 'ratelimit:oauth-authorize',
  analytics: true,
})

/**
 * GET /oauth/authorize, per caller IP (fails closed in its seam). Never per
 * user: a cross-site page can navigate a signed-in person there at will.
 */
export const oauthAuthorizePageRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(60, '10 m'),
  prefix: 'ratelimit:oauth-authorize-page',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/** Generous for one network of honest clients, tight for a bearer-guessing loop. */
const MCP_IP_REQUESTS_PER_MINUTE = 120

/**
 * `/api/mcp`, one IP: peeked before the token lookup, spent only by failed
 * bearers (fails open in its seam).
 */
export const mcpIpRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(MCP_IP_REQUESTS_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:mcp-ip',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/**
 * As many refusals as the per-token limit allows requests, so a token's
 * lookups stay within twice its own limit.
 */
const MCP_BEARER_REFUSALS_PER_MINUTE = 60

/**
 * `/api/mcp`, one bearer (by its hash): peeked before the token lookup, spent
 * only by a valid token its own limits refuse (fails open in its seam).
 */
export const mcpBearerRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(MCP_BEARER_REFUSALS_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:mcp-bearer',
  // Off: the identifier is a per-token hash, kept out of Upstash analytics.
  analytics: false,
})

/** `/api/mcp`, every request of one user (fails open in its seam). */
export const mcpReadRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(60, '1 m'),
  prefix: 'ratelimit:mcp-read',
  analytics: true,
})

/** `/api/mcp`, every request made with one access token (fails open in its seam). */
export const mcpTokenRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(60, '1 m'),
  prefix: 'ratelimit:mcp-token',
  analytics: true,
})

/** `/api/mcp`, every write tool call of one user (fails closed in its seam). */
export const mcpWriteRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(20, '10 m'),
  prefix: 'ratelimit:mcp-write',
  analytics: true,
})

// `POST /api/client-errors`, per caller IP (fails open in the route). Its own
// limiter so the shared one, keyed on user ids elsewhere, is not the one that
// sees IPs, and analytics stay off for them.
export const clientErrorsRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(20, '10 s'),
  prefix: 'ratelimit:client-errors',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

// The second step (docs/agents/mfa.md). Which of these refuse when the limiter
// is down is decided with their callers (src/server/mfa/limits.ts).

const MFA_TRIES_PER_ACCOUNT = 5
const MFA_TRIES_PER_IP = 30
const RECOVERY_TRIES_PER_ACCOUNT = 300
const EMAIL_CODE_TRIES_PER_ACCOUNT = 10
const EMAILS_PER_ACCOUNT = 5
const EMAILS_PER_IP = 10
const SIGN_IN_EMAILS_PER_DAY = 80

/** Authenticator codes, per account: six digits can be guessed, so few tries. */
export const mfaAccountRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(MFA_TRIES_PER_ACCOUNT, '15 m'),
  prefix: 'ratelimit:mfa-account',
  analytics: false,
})

/**
 * Recovery codes, per account. Their 80 random bits cannot be guessed, so this
 * is far above what one IP may try: a stranger's wrong codes never use up the
 * owner's way back in.
 */
export const mfaRecoveryRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(RECOVERY_TRIES_PER_ACCOUNT, '15 m'),
  prefix: 'ratelimit:mfa-recovery',
  analytics: false,
})

/** Typed codes from one IP, whichever account. */
export const mfaIpRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(MFA_TRIES_PER_IP, '15 m'),
  prefix: 'ratelimit:mfa-ip',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/** Emailed codes typed in, per session, or per code when it is to sign in with. Each code also has five tries of its own. */
export const emailCodeRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(EMAIL_CODE_TRIES_PER_ACCOUNT, '15 m'),
  prefix: 'ratelimit:email-code',
  analytics: false,
})

/** Codes sent by email, per account, or per address when they are to sign in with. */
export const emailAccountRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(EMAILS_PER_ACCOUNT, '1 h'),
  prefix: 'ratelimit:email-account',
  analytics: false,
})

/** Codes sent by email at the request of one IP, whichever account. */
export const emailIpRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(EMAILS_PER_IP, '1 h'),
  prefix: 'ratelimit:email-ip',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/** Codes to sign in with, everyone's together: the rest of a day's emails are kept for the others. */
export const signInEmailDayRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(SIGN_IN_EMAILS_PER_DAY, '1 d'),
  prefix: 'ratelimit:sign-in-email-day',
  analytics: false,
})

/** Passkey requests and answers, per IP: each writes or ends a stored challenge. */
export const passkeyRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(30, '1 m'),
  prefix: 'ratelimit:passkey',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})
