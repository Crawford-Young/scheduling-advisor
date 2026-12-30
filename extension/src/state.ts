import { z } from 'zod'
import {
  readableBlockedSitesSchema,
  siteDomainSchema,
  type BlockedSites,
} from '@/lib/site-blocking'
import type { StorageArea } from './chrome-api'
import type { Problem } from './messages'

// Everything the extension keeps, in `chrome.storage.local`, but for the tabs it
// has asked to move (`loadAsked`). The service worker is stopped at will, so it
// holds nothing itself. Each part is checked on its own as it is read: a damaged
// one counts as absent and costs none of the others.

export interface Session {
  /** Names one sign-in, so a request begun under another can be told apart. */
  readonly id: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiresAt: number
}

export interface StoredList extends BlockedSites {
  readonly fetchedAt: number
}

export interface LastCheck {
  readonly at: number
  readonly problem: Problem | null
}

export interface State {
  readonly session: Session | null
  readonly list: StoredList | null
  readonly lastCheck: LastCheck | null
  readonly pausedUntil: number | null
}

export const EMPTY_STATE: State = { session: null, list: null, lastCheck: null, pausedUntil: null }
const KEYS = ['session', 'list', 'lastCheck', 'pausedUntil'] as const

const PROBLEMS = [
  'signIn',
  'plan',
  'busy',
  'server',
  'offline',
  'access',
] as const satisfies Problem[]
const instant = z.number()

/** Whether a rule may be made for this name: a public host as written, and not Cybond's own. */
const isSite = (domain: string): boolean =>
  siteDomainSchema.safeParse(domain).success && new URL(`https://${domain}`).hostname === domain

/** The list as answered, each name taken exactly as sent. */
const listShape = readableBlockedSitesSchema.transform(({ rules, windows }) => ({
  rules: rules.filter(({ domain }) => isSite(domain)),
  windows,
}))

const sessionSchema = z.object({
  id: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: instant,
})
const fetchedAtSchema = z.object({ fetchedAt: instant })
const lastCheckSchema = z.object({ at: instant, problem: z.enum(PROBLEMS).nullable() })

/** An answer of `GET /api/site-blocking`, or null for anything else. */
export function readBlockedSites(body: unknown): BlockedSites | null {
  return listShape.safeParse(body).data ?? null
}

function readStoredList(value: unknown): StoredList | null {
  const list = readBlockedSites(value)
  const read = fetchedAtSchema.safeParse(value).data
  return list && read ? { ...list, ...read } : null
}

export async function loadState(area: StorageArea): Promise<State> {
  const stored = await area.get(KEYS)
  return {
    session: sessionSchema.safeParse(stored.session).data ?? null,
    list: readStoredList(stored.list),
    lastCheck: lastCheckSchema.safeParse(stored.lastCheck).data ?? null,
    pausedUntil: instant.safeParse(stored.pausedUntil).data ?? null,
  }
}

/** Keeps the parts named; a null one is kept as absent. */
export async function saveState(area: StorageArea, part: Partial<State>): Promise<void> {
  await area.set(part)
}

export async function clearState(area: StorageArea): Promise<void> {
  await area.remove(KEYS)
}

// In `chrome.storage.session`, which is memory and ends with the browser, as the
// numbers of the tabs do.
const ASKED_KEY = 'asked'
const askedSchema = z.array(z.number())

/** The tabs already asked to leave the blocked site they still show: numbers, no addresses. */
export async function loadAsked(area: StorageArea): Promise<readonly number[]> {
  const stored = await area.get([ASKED_KEY])
  return askedSchema.safeParse(stored[ASKED_KEY]).data ?? []
}

export async function saveAsked(area: StorageArea, tabIds: readonly number[]): Promise<void> {
  await area.set({ [ASKED_KEY]: tabIds })
}
