import type { FirstPartyScope } from '@/server/oauth/config'

// What Cybond's own clients are called and said to do, on the consent screen
// and in Settings → Connected apps. Keyed by the one scope each holds, which no
// other client can be given (docs/agents/mcp-oauth.md), so a name a stranger's
// app picked never gets this copy. Pure: safe in client bundles.

export interface FirstPartyCopy {
  /** The consent screen's heading. */
  readonly heading: string
  /** What it is, under the heading. */
  readonly intro: string
  /** The end of "It will never:". */
  readonly never: string
  /** What disconnecting it does, in Settings. */
  readonly disconnected: string
}

const FIRST_PARTY_COPY: Readonly<Record<FirstPartyScope, FirstPartyCopy>> = {
  'blocker:read': {
    heading: 'Connect Cybond Site Blocker to Cybond?',
    intro:
      'Cybond Site Blocker is a browser extension made by Cybond. It blocks the sites on your list except during the events you choose.',
    never: 'see any other event, change your calendar, or tell Cybond which sites you visit.',
    disconnected: 'It can no longer read your site blocking list.',
  },
  'app:use': {
    heading: 'Sign in to the Cybond phone app?',
    intro:
      "This is Cybond's own app for your phone. Only continue if you just chose to sign in from the app.",
    never:
      'see your friends or their events, see your email or payment details, use your Cy tokens, or change your sharing settings.',
    disconnected:
      'It can no longer see your calendar or log check-ins, on any phone you signed in on.',
  },
}

/** The copy of the Cybond client that holds these scopes, or null for any other client. */
export function firstPartyCopyOf(scopes: readonly string[]): FirstPartyCopy | null {
  const own = Object.entries(FIRST_PARTY_COPY).find(([scope]) => scopes.includes(scope))
  return own?.[1] ?? null
}
