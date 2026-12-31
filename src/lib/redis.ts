import { Redis } from '@upstash/redis'
import { Ratelimit } from '@upstash/ratelimit'
import { env } from '@/env'
import { createActivityNoter, notingActivity } from '@/lib/reminder-activity'

export const redis = new Redis({
  url: env.UPSTASH_REDIS_REST_URL,
  token: env.UPSTASH_REDIS_REST_TOKEN,
})

/**
 * Tells the reminder sender someone is active. The limiters wrapped in
 * `notingActivity` do it for every request that can write a reminder; a new
 * limiter in front of such a write needs the wrapper too, and a write no
 * limiter stands in front of calls this first. Never on one keyed by
 * IP: anonymous traffic would keep the sender reading Postgres.
 */
export const noteReminderActivity = createActivityNoter(redis)

export const ratelimit = notingActivity(
  new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(20, '10 s'),
    analytics: true,
  }),
  noteReminderActivity,
)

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
export const googleSyncNowRatelimit = notingActivity(
  new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(6, '10 m'),
    prefix: 'ratelimit:google-sync-now',
    analytics: false,
  }),
  noteReminderActivity,
)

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
export const mcpReadRatelimit = notingActivity(
  new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(60, '1 m'),
    prefix: 'ratelimit:mcp-read',
    analytics: true,
  }),
  noteReminderActivity,
)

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

// `/api/v1`, the phone app's API (docs/agents/api-v1.md): the same buckets as
// `/api/mcp`, each its own; all fail open in their seams but the write one.

/** `/api/v1`, one IP: peeked before the token lookup, spent only by failed bearers. */
export const apiIpRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(MCP_IP_REQUESTS_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:api-ip',
  // Off: the identifier carries a client IP, kept out of Upstash analytics.
  analytics: false,
})

/** `/api/v1`, one bearer (by its hash): spent only by a valid token over its limits. */
export const apiBearerRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(MCP_BEARER_REFUSALS_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:api-bearer',
  // Off: the identifier is a per-token hash, kept out of Upstash analytics.
  analytics: false,
})

/** Room for opening the app and loading the plan of every session of a week ahead of time. */
const API_REQUESTS_PER_MINUTE = 120

/** `/api/v1`, every request of one user. */
export const apiReadRatelimit = notingActivity(
  new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(API_REQUESTS_PER_MINUTE, '1 m'),
    prefix: 'ratelimit:api-read',
    analytics: true,
  }),
  noteReminderActivity,
)

/** Room for sending a queue of check-ins made offline. */
const API_WRITES_PER_MINUTE = 30

/** `/api/v1`, every write of one user (fails closed in its seam). */
export const apiWriteRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(API_WRITES_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:api-write',
  analytics: true,
})

/** The extension reads about every 5 minutes and at each window's edge, from each browser. */
const BLOCKER_READS_PER_MINUTE = 30

/**
 * `/api/site-blocking`, every read of one user (fails open in its seam). It
 * notes no reminder activity: the extension polls whether or not its owner is there.
 */
export const blockerReadRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(BLOCKER_READS_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:blocker-read',
  analytics: false,
})

/** Each change of what a series edit shares more asks once. */
const OPENED_COUNTS_PER_MINUTE = 60

/**
 * `/api/series/opened-count`, every count of one user (fails open in the
 * route). It has its own budget, so a count spends nothing the save after it
 * needs, and it notes no reminder activity: it writes nothing.
 */
export const openedCountRatelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(OPENED_COUNTS_PER_MINUTE, '1 m'),
  prefix: 'ratelimit:opened-count',
  analytics: false,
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
