// A plain, client-safe module (cybond-specs#21): the active signup deal as
// pages pass it to client components, and its one line of copy.

/** The signup deal on offer now: its name and the tokens a new account gets. */
export interface SignupDeal {
  readonly label: string
  readonly tokens: number
}

/**
 * "Launch week: 50 free tokens for new accounts". No dates: the end date in
 * the viewer's zone would differ between the server render and the browser.
 */
export function formatSignupDeal(deal: SignupDeal): string {
  return `${deal.label}: ${deal.tokens} free tokens for new accounts`
}
