import { siteAccess } from './access'
import type { ChromeApi } from './chrome-api'
import { CONNECTIONS_URL, SETTINGS_URL } from './config'
import type { Account, SignOutResult, SiteView, Snapshot } from './messages'
import { ask, byId, follow, onClick, say } from './page'
import {
  checkedText,
  createClock,
  noticeText,
  pauseText,
  signInText,
  siteStateText,
  titlesText,
} from './text'

// The options page: the sign-in, the list as last read, and site access.

declare const chrome: ChromeApi

const ACCOUNT: Readonly<Record<Account, string>> = {
  signedOut: 'Not signed in: nothing is blocked',
  signedIn: 'Signed in to Cybond',
  expired: 'Signed out by Cybond',
}
const SIGNED_OUT: Readonly<Record<SignOutResult, string>> = {
  done: 'Signed out.',
  unconfirmed:
    'Signed out here. Cybond could not be told, so it may still list this connection: remove it under Connected apps.',
}

const clock = createClock()
const account = byId('account')
const problem = byId('problem')
const checked = byId('checked')
const paused = byId('paused')
const note = byId('note')
const connections = byId('connections')
const signIn = byId('sign-in')
const signOut = byId('sign-out')
const check = byId('check')
const pause = byId('pause')
const sites = byId('sites')
const heading = byId('sites-heading')
const empty = byId('empty')
const access = byId('access')
const list = byId('list')
const allowAll = byId('allow-all')
let withoutAccess: readonly string[] = []
let drawn = ''

function element(tag: string, text: string, className = ''): HTMLElement {
  const made = document.createElement(tag)
  made.textContent = text
  made.className = className
  return made
}

/** Asks the browser for the sites' access. It answers only a click, so nothing comes before. */
async function allow(domains: readonly string[]): Promise<void> {
  await chrome.permissions.request({ origins: domains.map(siteAccess) })
  await redraw()
}

function siteRow(site: SiteView, now: number): HTMLElement {
  const about = document.createElement('div')
  about.append(
    element('strong', site.domain),
    ...[
      siteStateText(site, now, clock),
      titlesText(site.titles),
      site.allowed ? '' : 'No site access',
    ]
      .filter((line) => line !== '')
      .map((line) => element('p', line, 'muted')),
  )
  const row = document.createElement('li')
  row.append(about)
  if (!site.allowed) {
    const button = element('button', 'Allow access', 'button')
    button.setAttribute('type', 'button')
    button.setAttribute('aria-label', `Allow access to ${site.domain}`)
    onClick(button, () => allow([site.domain]))
    row.append(button)
  }
  return row
}

/** Draws the list anew when it reads differently, and keeps the focus in it. */
function drawSites(listed: readonly SiteView[], now: number): void {
  const rows = listed.map((site) => siteRow(site, now))
  const markup = rows.map((row) => row.outerHTML).join('')
  withoutAccess = listed.filter((site) => !site.allowed).map(({ domain }) => domain)
  const focused = document.activeElement
  const label = list.contains(focused) ? focused!.getAttribute('aria-label') : null
  if (markup !== drawn) list.replaceChildren(...rows)
  drawn = markup
  empty.hidden = listed.length > 0
  access.hidden = withoutAccess.length === 0
  allowAll.hidden = withoutAccess.length < 2
  if (label === null) return
  const same = [...list.querySelectorAll<HTMLElement>('button')].find(
    (button) => button.getAttribute('aria-label') === label,
  )
  ;(same ?? heading).focus()
}

function draw(snapshot: Snapshot): void {
  const now = Date.now()
  const signedOut = snapshot.account === 'signedOut'
  say(account, ACCOUNT[snapshot.account])
  say(problem, noticeText(snapshot))
  say(checked, signedOut ? '' : checkedText(snapshot, now, clock))
  say(paused, pauseText(snapshot.pausedUntil, now, clock))
  signIn.hidden = snapshot.account === 'signedIn'
  signIn.textContent = signedOut ? 'Sign in to Cybond' : 'Sign in again'
  signOut.hidden = signedOut
  check.hidden = snapshot.account !== 'signedIn'
  const outdated = snapshot.problem !== null && snapshot.sites.length > 0
  pause.hidden = snapshot.pausedUntil !== null || !(snapshot.held || outdated)
  // Without a first answer nothing is known of the list, not even that it is empty.
  sites.hidden = snapshot.checkedAt === null
  drawSites(snapshot.sites, now)
  // A button that did its work goes away: the focus moves to its section's heading.
  const gone = document.activeElement?.closest('section')
  if (document.activeElement?.closest('[hidden]')) gone?.querySelector('h2')?.focus()
}

byId('settings').setAttribute('href', SETTINGS_URL)
byId('connections-link').setAttribute('href', CONNECTIONS_URL)

const redraw = follow(chrome, draw)
onClick(signIn, async () => {
  connections.hidden = true
  say(note, signInText(await ask(chrome, 'signIn')))
  await redraw()
})
onClick(signOut, async () => {
  const result = await ask(chrome, 'signOut')
  say(note, SIGNED_OUT[result])
  connections.hidden = result === 'done'
  await redraw()
})
onClick(check, async () => {
  const snapshot = await ask(chrome, 'check')
  say(note, snapshot.problem === null ? 'The list is up to date.' : '')
  await redraw()
})
onClick(pause, async () => {
  say(note, '')
  await ask(chrome, 'pause')
  await redraw()
})
onClick(allowAll, () => allow(withoutAccess))
