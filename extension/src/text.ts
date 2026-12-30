import type { Problem, SignInResult, SiteView, Snapshot } from './messages'

// Every sentence the two pages show, from a snapshot and a clock.

const DAY_MS = 86_400_000

export interface Clock {
  /** A moment as said at `now`: the time alone, with the day when it is another one. */
  when(moment: number, now: number): string
}

/** Written the reader's own way: the browser's locale and time zone unless given. */
export function createClock(locale?: string, timeZone?: string): Clock {
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone })
  const day = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone,
  })
  return {
    when: (moment, now) => {
      if (day.format(moment) === day.format(now)) return time.format(moment)
      if (day.format(moment) === day.format(now + DAY_MS))
        return `tomorrow at ${time.format(moment)}`
      return `${day.format(moment).replace(',', '')}, ${time.format(moment)}`
    },
  }
}

export interface BlockedText {
  readonly title: string
  readonly state: string
  /** Whether to offer the way into the site. */
  readonly open: boolean
  /** Whether to offer the 15 minute pause. */
  readonly pause: boolean
}

const PROBLEMS: Readonly<Record<Problem, string>> = {
  signIn: 'Cybond ended this sign-in, so the list is not being updated. Sign in again.',
  plan: 'Your Cybond plan is not active, so the list is not being updated.',
  busy: 'Cybond is busy, so the list may be out of date. The next check tries again.',
  server: 'Cybond had a fault, so the list may be out of date. The next check tries again.',
  offline:
    'Cybond could not be reached, so the list may be out of date. The next check tries again.',
  access:
    'The browser keeps the extension from reaching Cybond. Allow cybond.crawfordyoung.dev under site access, in the extension’s details.',
}

/** Why the list is not newer; empty when it is up to date. */
export function problemText(problem: Problem | null): string {
  return problem === null ? '' : PROBLEMS[problem]
}

const FAULT = 'Cybond had a fault, so the sign-in did not finish. Try again later.'
const SIGN_IN: Readonly<Record<SignInResult, string>> = {
  done: '',
  unfinished: 'The sign-in was not finished.',
  signIn: FAULT,
  plan: 'Your Cybond plan is not active, so the sign-in did not finish.',
  busy: 'Cybond is busy. Try again in a minute.',
  server: FAULT,
  offline: 'Cybond could not be reached. Try again later.',
  access: PROBLEMS.access,
}

/** What stopped a sign-in; empty when it worked. */
export function signInText(result: SignInResult): string {
  return SIGN_IN[result]
}

export function checkedText(checkedAt: number | null, now: number, clock: Clock): string {
  return checkedAt === null ? 'Not checked yet' : `Last checked ${clock.when(checkedAt, now)}`
}

export function pauseText(pausedUntil: number | null, now: number, clock: Clock): string {
  return pausedUntil === null ? '' : `All blocking is paused until ${clock.when(pausedUntil, now)}`
}

export function titlesText(titles: readonly string[]): string {
  return titles.length === 0 ? '' : `Opens during: ${titles.join(', ')}`
}

/** One site's state in a line, for the list on the options page. */
export function siteStateText({ status }: SiteView, now: number, clock: Clock): string {
  switch (status.kind) {
    case 'always':
      return 'Always blocked'
    case 'closed':
      return 'Blocked'
    case 'open':
      return `Open until ${clock.when(status.until, now)}`
    case 'waiting':
      return `Blocked until ${clock.when(status.opensAt, now)} (next: ${status.title})`
  }
}

function blockedState(site: SiteView, problem: Problem | null, now: number, clock: Clock): string {
  if (site.status.kind === 'always') return 'Always blocked: no event opens it.'
  if (site.status.kind !== 'closed') return siteStateText(site, now, clock)
  // Once the known windows run out, an old list says nothing about later ones.
  const known =
    problem === null
      ? 'Nothing on your calendar opens it in the next 24 hours.'
      : 'No later opening time is known.'
  return `${known} It opens during: ${site.titles.join(', ')}`
}

/** What the blocked page says about `domain`, the site it was opened for. */
export function blockedText(
  { sites, problem, pausedUntil }: Snapshot,
  domain: string,
  now: number,
  clock: Clock,
): BlockedText {
  const site = sites.find((listed) => listed.domain === domain)
  if (site === undefined) {
    return {
      title: 'This site is not blocked',
      state: 'It is not on your list of blocked sites.',
      open: false,
      pause: false,
    }
  }
  const paused = pauseText(pausedUntil, now, clock)
  const open = paused !== '' || site.status.kind === 'open'
  return {
    title: `${domain} is ${open ? 'open' : 'blocked'}`,
    state: paused || blockedState(site, problem, now, clock),
    open,
    pause: !open && problem !== null,
  }
}
