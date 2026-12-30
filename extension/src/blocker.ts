import type { BlockedSites } from '@/lib/site-blocking'
import { siteAccess, staleAccess } from './access'
import type { ChromeApi } from './chrome-api'
import {
  CHECK_EVERY_MINUTES,
  CYBOND_ACCESS,
  MINUTE_MS,
  PAUSE_MS,
  REDIRECT_PATH,
  TOKEN_MARGIN_MS,
} from './config'
import type { Problem, SignInResult, SignOutResult, Snapshot } from './messages'
import { blockedPagePath, PAUSE_RULE, PAUSE_RULE_ID, siteRules } from './rules'
import { blockingRule, nextEdge, pauseActive, siteStatus } from './schedule'
import { createServer, signInRequest } from './server'
import {
  clearState,
  loadAsked,
  loadState,
  saveAsked,
  saveState,
  type Session,
  type State,
} from './state'

// What the extension does, over what it has stored. The browser stops the
// service worker whenever it is idle, so nothing here is remembered between
// calls: each one reads the state, acts and writes it back.
//
// Four locks, held across the worker and any other context of the extension:
// `check` for a whole exchange with Cybond, so one refresh token is never sent
// twice (Cybond ends a sign-in whose spent token comes back); `state` for each
// read-then-write, so a sign-out is never undone by an answer that was already
// on its way; `rules` for each rebuild of the browser's rules; `tabs` for each
// change to which tabs have been asked to move.

const CHECK_LOCK = 'check'
const STATE_LOCK = 'state'
const RULES_LOCK = 'rules'
const TABS_LOCK = 'tabs'
/** The alarm for the next moment a site opens or closes, or a pause ends. */
export const EDGE_ALARM = 'edge'

/** The part of `navigator.locks` used here. */
export interface Locks {
  request<T>(name: string, run: () => Promise<T>): Promise<T>
}

export interface Env {
  readonly chrome: ChromeApi
  readonly fetch: typeof fetch
  readonly locks: Locks
  readonly now: () => number
}

export interface Blocker {
  /** Rebuilds the browser's rules and the edge alarm from what is stored. Moves no open tab. */
  apply(): Promise<void>
  /**
   * Asks Cybond for the list, when signed in, and applies what is stored then,
   * new or not. Last, the open tabs that show a blocked site go to the blocked page.
   */
  check(): Promise<void>
  /** Moves the open tabs as a check does, asking Cybond only when the last answer is outdated. */
  guardTabs(): Promise<void>
  /** Opens every site for 15 minutes, when the last check brought no list or it cannot be read. */
  pause(): Promise<Snapshot>
  signIn(): Promise<SignInResult>
  signOut(): Promise<SignOutResult>
  snapshot(): Promise<Snapshot>
  /** Does so when this tab, whose address has changed, shows a blocked site. */
  guardTab(tabId: number, url: string): Promise<void>
}

/** Why there is no newer list. A list without a sign-in is one Cybond ended. */
function problemOf({ session, list, lastCheck }: State): Problem | null {
  if (session === null) return list === null ? null : 'signIn'
  return lastCheck?.problem ?? null
}

function accountOf({ session, list }: State): Snapshot['account'] {
  if (session !== null) return 'signedIn'
  return list === null ? 'signedOut' : 'expired'
}

function runningPause({ pausedUntil }: State, now: number): number | null {
  return pauseActive(pausedUntil, now) ? pausedUntil : null
}

/** The next moment anything changes by the clock alone. */
function nextChange(state: State, now: number): number | null {
  const moments = [state.list && nextEdge(state.list, now), runningPause(state, now)]
  const ahead = moments.filter((moment) => moment !== null)
  return ahead.length === 0 ? null : Math.min(...ahead)
}

export function createBlocker({ chrome, fetch: send, locks, now }: Env): Blocker {
  const { local: area, session: memory } = chrome.storage
  const server = createServer(send, now)
  let signingIn: Promise<SignInResult> | null = null

  const reachesCybond = (): Promise<boolean> =>
    chrome.permissions.contains({ origins: [CYBOND_ACCESS] })

  /** Writes `part` unless the sign-in it belongs to is over; answers whether it did. */
  function saveFor(session: Session, part: Partial<State>): Promise<boolean> {
    return locks.request(STATE_LOCK, async () => {
      const current = (await loadState(area)).session?.id === session.id
      if (current) await saveState(area, part)
      return current
    })
  }

  async function allowedSites(domains: readonly string[]): Promise<ReadonlySet<string>> {
    const held = await Promise.all(
      domains.map((domain) => chrome.permissions.contains({ origins: [siteAccess(domain)] })),
    )
    return new Set(domains.filter((_, index) => held[index]))
  }

  /** Gives back the access to sites that are on the list no more. */
  async function dropStaleAccess(domains: readonly string[]): Promise<void> {
    const { origins = [] } = await chrome.permissions.getAll()
    const stale = staleAccess(origins, domains)
    if (stale.length > 0) await chrome.permissions.remove({ origins: stale })
  }

  /** The listed sites that are blocked at this moment. */
  function blockedNow(state: State): string[] {
    const { list } = state
    if (list === null || runningPause(state, now()) !== null) return []
    return list.rules
      .filter((site) => siteStatus(list, site, now()).kind !== 'open')
      .map(({ domain }) => domain)
  }

  async function rebuild(): Promise<void> {
    const state = await loadState(area)
    if (state.list === null && state.session !== null) await holdRules(state)
    else await replaceRules(state, state.list ?? { rules: [], windows: [] })
    const when = nextChange(state, now())
    if (when === null) await chrome.alarms.clear(EDGE_ALARM)
    else await chrome.alarms.create(EDGE_ALARM, { when })
  }

  /**
   * Signed in without a list: the first read is still to come, or what was kept
   * is damaged. The browser's rules stand until the next check. A pause goes on
   * top of them, since nothing could make them again after it.
   */
  async function holdRules(state: State): Promise<void> {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [PAUSE_RULE_ID],
      addRules: runningPause(state, now()) === null ? [] : [PAUSE_RULE],
    })
  }

  /** Whether the rules of a list that cannot be read still stand. */
  async function holdsRules({ session, list }: State): Promise<boolean> {
    if (list !== null || session === null) return false
    return (await chrome.declarativeNetRequest.getDynamicRules()).length > 0
  }

  async function replaceRules(state: State, list: BlockedSites): Promise<void> {
    const domains = list.rules.map(({ domain }) => domain)
    await dropStaleAccess(domains)
    const old = await chrome.declarativeNetRequest.getDynamicRules()
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: old.map(({ id }) => id),
      addRules: siteRules(list, blockedNow(state), await allowedSites(domains)),
    })
  }

  /**
   * Whether the last check still says what is open: since then no window began or
   * ended, no pause ended and no other check fell due.
   */
  function isCurrent(state: State): boolean {
    if (state.lastCheck === null) return false
    const { at } = state.lastCheck
    const change = nextChange(state, at) ?? Infinity
    return at <= now() && now() < Math.min(change, at + CHECK_EVERY_MINUTES * MINUTE_MS)
  }

  /** The listed site that keeps `url` blocked now, if one does. */
  function siteBlocking(state: State, url: string): string | undefined {
    if (state.list === null || !URL.canParse(url)) return undefined
    const domain = blockingRule(state.list, new URL(url).hostname)?.domain
    return blockedNow(state).find((blocked) => blocked === domain)
  }

  /** The open tabs that show a blocked site, each with that site. */
  async function blockedTabs(): Promise<ReadonlyMap<number, string>> {
    const state = await loadState(area)
    const found = new Map<number, string>()
    for (const { id, url } of await chrome.tabs.query({})) {
      const site = url === undefined ? undefined : siteBlocking(state, url)
      if (id !== undefined && site !== undefined) found.set(id, site)
    }
    return found
  }

  /** Keeps of the tabs asked to move those that `stays` holds for. */
  async function keepAsked(stays: (tabId: number) => boolean): Promise<void> {
    const asked = await loadAsked(memory)
    const kept = asked.filter(stays)
    if (kept.length < asked.length) await saveAsked(memory, kept)
  }

  const forgetTab = (tabId: number): Promise<void> =>
    locks.request(TABS_LOCK, () => keepAsked((asked) => asked !== tabId))

  /** Forgets the tabs that are closed or whose site is open. */
  async function forgetOpenSites(): Promise<void> {
    const blocked = await blockedTabs()
    await keepAsked((tabId) => blocked.has(tabId))
  }

  /**
   * Sends the open tabs that show a blocked site to the blocked page. A page may
   * have the browser ask the person first, who can choose to stay: each tab is
   * asked once, until its site has been open or its address changes.
   */
  async function moveTabs(): Promise<void> {
    const moving = await locks.request(TABS_LOCK, async () => {
      const blocked = await blockedTabs()
      const asked = await loadAsked(memory)
      const unasked = [...blocked].filter(([tabId]) => !asked.includes(tabId))
      if (unasked.length > 0) await saveAsked(memory, [...blocked.keys()])
      return unasked
    })
    await Promise.all(
      moving.map(([tabId, site]) =>
        // One that closed meanwhile, or that the browser holds, keeps no other back.
        chrome.tabs
          .update(tabId, { url: chrome.runtime.getURL(blockedPagePath(site)) })
          .catch(() => forgetTab(tabId)),
      ),
    )
  }

  async function apply(): Promise<void> {
    await locks.request(RULES_LOCK, rebuild)
    await locks.request(TABS_LOCK, forgetOpenSites)
  }

  async function snapshot(): Promise<Snapshot> {
    const state = await loadState(area)
    const { list } = state
    const allowed = await allowedSites(list?.rules.map(({ domain }) => domain) ?? [])
    const time = now()
    return {
      account: accountOf(state),
      sites:
        list?.rules.map((site) => ({
          ...site,
          status: siteStatus(list, site, time),
          allowed: allowed.has(site.domain),
        })) ?? [],
      checkedAt: list?.fetchedAt ?? null,
      problem: problemOf(state),
      pausedUntil: runningPause(state, time),
      changesAt: nextChange(state, time),
      held: await holdsRules(state),
    }
  }

  /** Notes that this check brought no list. A refused sign-in is dropped; the list stays. */
  async function noteProblem(session: Session, problem: Problem): Promise<void> {
    const lastCheck = { at: now(), problem }
    await saveFor(session, problem === 'signIn' ? { session: null, lastCheck } : { lastCheck })
  }

  /** The sign-in with a new pair, stored before anything uses it; null when there is none. */
  async function renew(session: Session): Promise<Session | null> {
    const answer = await server.refresh(session.refreshToken)
    if (answer.kind === 'failed') {
      await noteProblem(session, answer.problem)
      return null
    }
    const next = { ...answer.tokens, id: session.id }
    return (await saveFor(session, { session: next })) ? next : null
  }

  async function readList(stored: Session): Promise<void> {
    if (!(await reachesCybond())) return noteProblem(stored, 'access')
    const ending = stored.expiresAt <= now() + TOKEN_MARGIN_MS
    let session = ending ? await renew(stored) : stored
    if (session === null) return
    let answer = await server.readList(session.accessToken)
    if (answer.kind === 'failed' && answer.problem === 'signIn' && !ending) {
      session = await renew(session)
      if (session === null) return
      answer = await server.readList(session.accessToken)
    }
    if (answer.kind === 'failed') return noteProblem(session, answer.problem)
    const time = now()
    await saveFor(session, {
      list: { ...answer.list, fetchedAt: time },
      lastCheck: { at: time, problem: null },
    })
  }

  /** Reads the list where `due` says so, applies what is stored, then moves the open tabs. */
  async function update(due: (state: State) => boolean): Promise<void> {
    await locks.request(CHECK_LOCK, async () => {
      const state = await loadState(area)
      if (state.session !== null && due(state)) await readList(state.session)
    })
    await apply()
    await moveTabs()
  }

  const check = (): Promise<void> => update(() => true)
  const guardTabs = (): Promise<void> => update((state) => !isCurrent(state))

  async function runSignIn(): Promise<SignInResult> {
    if ((await loadState(area)).session !== null) return 'done'
    if (!(await reachesCybond())) return 'access'
    const request = await signInRequest(chrome.identity.getRedirectURL(REDIRECT_PATH))
    // A closed window and a page that did not load both reject.
    const answer = await chrome.identity
      .launchWebAuthFlow({ url: request.url, interactive: true })
      .catch(() => undefined)
    const issued = answer === undefined ? null : await server.exchange(request, answer)
    if (issued === null) return 'unfinished'
    if (issued.kind === 'failed') return issued.problem
    await locks.request(STATE_LOCK, () =>
      saveState(area, { session: { ...issued.tokens, id: crypto.randomUUID() }, lastCheck: null }),
    )
    await check()
    return 'done'
  }

  return {
    apply,
    check,
    guardTabs,
    snapshot,
    pause: async () => {
      await locks.request(STATE_LOCK, async () => {
        const state = await loadState(area)
        const outdated = state.list !== null && problemOf(state) !== null
        if (outdated || (await holdsRules(state))) {
          await saveState(area, { pausedUntil: now() + PAUSE_MS })
        }
      })
      await apply()
      return snapshot()
    },
    signIn: () => {
      signingIn ??= runSignIn().finally(() => {
        signingIn = null
      })
      return signingIn
    },
    signOut: async () => {
      const session = await locks.request(STATE_LOCK, async () => {
        const state = await loadState(area)
        await clearState(area)
        return state.session
      })
      await apply()
      if (session === null) return 'done'
      return (await server.revoke(session.refreshToken)) ? 'done' : 'unconfirmed'
    },
    guardTab: async (tabId, url) => {
      await forgetTab(tabId)
      if (siteBlocking(await loadState(area), url) !== undefined) await guardTabs()
    },
  }
}
