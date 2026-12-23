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

/**
 * Why a connect ended without a new grant. The words stay true for a person who
 * was reconnecting, or adding access, and still has what they had. `cancelled`: they said no.
 * `no-access`: they agreed to less than Cybond needs. `other-account`: another
 * account is connected already. `expired`: it took too long, or the answer was
 * not for this person. `failed`: anything else.
 */
const CONNECT_NOTICES = {
  cancelled: 'You cancelled at Google, so nothing changed.',
  'no-access':
    'Cybond needs every permission it asks Google for, so nothing changed. Connect again and leave each box ticked.',
  'other-account':
    'That is a different Google account from the one you connected. To change accounts, disconnect Google Calendar first.',
  expired: 'That Google connection request is no longer valid, so nothing changed. Try again.',
  failed: 'Could not connect Google Calendar. Try again.',
} as const
export type GoogleConnectRefusal = keyof typeof CONNECT_NOTICES

/** The same for Outlook. `admin-approval`: their organization must allow the app first. */
const OUTLOOK_NOTICES = {
  cancelled: 'You cancelled at Microsoft, so nothing changed.',
  'admin-approval':
    'Your organization has to approve Cybond first, so nothing changed. Ask the person who manages your Microsoft account.',
  'no-access':
    'Cybond needs permission to read your calendars, so nothing changed. Connect again and accept what Microsoft asks.',
  'other-account':
    'That is a different Microsoft account from the one you connected. To change accounts, disconnect Outlook Calendar first.',
  expired: 'That Microsoft connection request is no longer valid, so nothing changed. Try again.',
  failed: 'Could not connect Outlook Calendar. Try again.',
} as const
export type OutlookConnectRefusal = keyof typeof OUTLOOK_NOTICES

/** Tells an Outlook refusal from a Google one in the one query parameter. */
const OUTLOOK_VALUE_PREFIX = 'outlook-'

/** The `?connect=` value of an Outlook refusal. */
export function outlookConnectValue(reason: OutlookConnectRefusal): string {
  return `${OUTLOOK_VALUE_PREFIX}${reason}`
}

const GOOGLE_NOTICES: ReadonlyMap<string, string> = new Map(Object.entries(CONNECT_NOTICES))
const ALL_NOTICES: ReadonlyMap<string, string> = new Map([
  ...GOOGLE_NOTICES,
  ...Object.entries(OUTLOOK_NOTICES).map(
    ([reason, words]) => [`${OUTLOOK_VALUE_PREFIX}${reason}`, words] as const,
  ),
])

export interface ConnectNoticeOptions {
  readonly outlookOffered: boolean
}

/**
 * The words for a `?connect=` value, or null for anything not on the list.
 * Anyone can write such a link, so while Outlook is not offered its values are
 * not on the list either.
 */
export function connectNotice(
  value: string | readonly string[] | undefined,
  { outlookOffered }: ConnectNoticeOptions,
): string | null {
  if (typeof value !== 'string') return null
  return (outlookOffered ? ALL_NOTICES : GOOGLE_NOTICES).get(value) ?? null
}
