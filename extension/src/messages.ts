import type { SiteStatus } from './schedule'

// What the two pages ask of the service worker, and what it answers. The pages
// hold no token and read no storage: a snapshot is all they draw from.

/** Why the last check brought no new list. */
export type Problem =
  /** Cybond no longer accepts the sign-in. */
  | 'signIn'
  /** The account's plan is not active. */
  | 'plan'
  /** Too many requests; the next check tries again. */
  | 'busy'
  /** Cybond answered with a fault, or with something unreadable. */
  | 'server'
  /** No answer at all. */
  | 'offline'
  /** The browser withholds the extension's access to Cybond. */
  | 'access'

export type Account =
  /** Never signed in here, or signed out here: nothing is blocked. */
  | 'signedOut'
  | 'signedIn'
  /** Cybond ended the sign-in: the last list still holds. */
  | 'expired'

export interface SiteView {
  readonly domain: string
  readonly titles: readonly string[]
  readonly status: SiteStatus
  /** Whether the browser lets the extension show its own page for the site. */
  readonly allowed: boolean
}

export interface Snapshot {
  readonly account: Account
  readonly sites: readonly SiteView[]
  /** When the list was last read, in milliseconds; null before the first time. */
  readonly checkedAt: number | null
  readonly problem: Problem | null
  /** When the running pause ends; null when none runs. */
  readonly pausedUntil: number | null
  /** The next moment this answer goes out of date; null when none is ahead. */
  readonly changesAt: number | null
  /** Whether the browser's last rules stand while the stored list cannot be read. */
  readonly held: boolean
}

export type SignInResult = 'done' | 'unfinished' | Problem
export type SignOutResult = 'done' | 'unconfirmed'

/** Every request a page can make, with its answer. */
export interface Replies {
  readonly snapshot: Snapshot
  readonly check: Snapshot
  readonly pause: Snapshot
  readonly signIn: SignInResult
  readonly signOut: SignOutResult
}

export type Request = keyof Replies
