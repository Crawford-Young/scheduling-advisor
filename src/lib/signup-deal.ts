// A plain, client-safe module (cybond-specs#21): the signup deal an account
// was given, as the calendar page passes it to the first run, and its one line
// of copy.

/** A signup deal: its name and the tokens it gave the account. */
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
