// A person's outside accounts (cybond-specs#63): what a `connections` row may
// hold, and what Settings says when a connect ends without one. Client-safe:
// this module must never import `@/db` (the schema imports its constants).

/** Also a CHECK on the table, so changing this list needs its own migration. */
export const CONNECTION_PROVIDERS = ['google', 'outlook'] as const
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number]

/**
 * Also a CHECK on the table, so changing this list needs its own migration.
 * - `active`: holds a refresh token the provider has not refused.
 * - `reconnect_needed`: the grant is gone (revoked, expired, or its stored
 *   tokens cannot be read). It holds no tokens. The row stays, so the person is
 *   told, until they connect again or disconnect.
 */
export const CONNECTION_STATUSES = ['active', 'reconnect_needed'] as const
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number]

/** The Settings query parameter a refused connect comes back with. */
export const CONNECT_PARAM = 'connect'
/** Next to it when Google may still have the grant that was refused. */
export const GRANT_LEFT_PARAM = 'left'
export const GRANT_LEFT = '1'

/**
 * Why a connect ended without a new grant. The words stay true for a person who
 * was reconnecting, or adding access, and still has what they had.
 * - `cancelled`: they said no.
 * - `no-access`: they agreed to less than Cybond needs.
 * - `other-account`: another account is connected already, and works.
 * - `other-needs-reconnect`: another account is connected, and does not work.
 * - `not-saved`: Google agreed, and Cybond could not store it.
 * - `busy`: another change to that Google account was still under way.
 * - `expired`: it took too long, or the answer was not for this person.
 * - `failed`: anything else.
 */
const CONNECT_NOTICES = {
  cancelled: 'You cancelled at Google, so nothing changed.',
  'no-access':
    'Cybond needs every permission it asks Google for, so nothing changed. Connect again and leave each box ticked.',
  'other-account':
    'That is a different Google account from the one you connected. To change accounts, disconnect Google Calendar first.',
  'other-needs-reconnect':
    'Your calendar connection to another Google account needs reconnecting. Reconnect it or disconnect it first.',
  'not-saved': "Couldn't save your calendar connection. Try again.",
  busy: "Couldn't save your calendar connection yet. Try again in a minute.",
  expired:
    "That Google connection request is no longer valid, so nothing changed. If Google Calendar isn't connected, try again.",
  failed: 'Could not connect Google Calendar. Try again.',
} as const
export type GoogleConnectRefusal = keyof typeof CONNECT_NOTICES

const GRANT_LEFT_NOTICE =
  "Google may still list Cybond for the account you chose. If that account isn't the one connected here, you can remove it in that Google Account's third-party access."

/** A query parameter as Next hands it over. */
type Param = string | readonly string[] | undefined

/** The words for a `?connect=` value and the `?left=` next to it, or null for a reason not on the list. */
export function connectNotice(reason: Param, left?: Param): string | null {
  if (typeof reason !== 'string' || !Object.hasOwn(CONNECT_NOTICES, reason)) return null
  const notice = CONNECT_NOTICES[reason as GoogleConnectRefusal]
  return left === GRANT_LEFT ? `${notice} ${GRANT_LEFT_NOTICE}` : notice
}
