import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { at, listOf, windowOf } from './test-support/lists'
import { byId, open, shown, stage, type Stage } from './test-support/page'
import { blockingState } from './test-support/stored'
import { createClock } from './text'

const LIST_PATH = '/api/site-blocking'
const REVOKE_PATH = '/api/oauth/revoke'
const SITES = ['games.example', 'video.example']
const clock = createClock()

let on: Stage

const said = (id: string, words: string | RegExp | null) =>
  vi.waitFor(() => {
    if (words instanceof RegExp) expect(shown(id)).toMatch(words)
    else expect(shown(id)).toBe(words)
  })
const time = (moment: string) => clock.when(at(moment), at('10:00'))
const rows = () => [...byId('list').children] as HTMLElement[]
const row = (index: number) =>
  [...rows()[index]!.querySelectorAll('strong, p, button')]
    .map((line) => line.textContent)
    .join(' ')
const allowButton = (domain: string) =>
  byId('list').querySelector<HTMLElement>(`[aria-label="Allow access to ${domain}"]`)
const access = (domain: string) => `*://*.${domain}/*`

/** Opens the page signed in, with one good check behind it. */
async function openSignedIn(): Promise<void> {
  Object.assign(on.chrome.area.items, blockingState(on.cybond, at('10:00')))
  await open('options')
  await said('account', 'Signed in to Cybond')
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: at('10:00') })
  on = stage()
  on.cybond.list = listOf(
    [
      { domain: 'games.example', titles: [] },
      { domain: 'video.example', titles: ['Puzzles', 'Gym'] },
    ],
    [windowOf('12:00', '13:00', 'Puzzles')],
  )
  on.chrome.webAuthFlow = async (url) => {
    const query = new URL(url).searchParams
    const answer = new URLSearchParams({
      code: 'c1',
      state: query.get('state')!,
      iss: 'https://cybond.crawfordyoung.dev',
    })
    return `${query.get('redirect_uri')}?${answer.toString()}`
  }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('signing in and out', () => {
  it('offers the sign-in alone before one, and says that nothing is blocked', async () => {
    await open('options')
    await said('account', 'Not signed in: nothing is blocked')
    expect(shown('sign-in')).toBe('Sign in to Cybond')
    for (const id of ['sites', 'check', 'sign-out', 'pause', 'problem', 'checked', 'note']) {
      expect(shown(id)).toBeNull()
    }
  })

  it('lists the sites once signed in', async () => {
    await open('options')
    await said('sign-in', 'Sign in to Cybond')
    byId('sign-in').focus()
    byId('sign-in').click()
    await said('account', 'Signed in to Cybond')
    await vi.waitFor(() => expect(rows()).toHaveLength(2))
    expect(shown('sign-in')).toBeNull()
    expect(document.activeElement).toBe(byId('account-heading'))
    expect(shown('checked')).toBe(`Last checked ${time('10:00')}`)
  })

  it('says when the sign-in was not finished', async () => {
    on.chrome.webAuthFlow = () => Promise.reject(new Error('The user did not approve access.'))
    await open('options')
    byId('sign-in').click()
    await said('note', 'The sign-in was not finished.')
    expect(shown('sign-in')).toBe('Sign in to Cybond')
  })

  it('signs out and says so', async () => {
    await openSignedIn()
    byId('sign-out').click()
    await said('account', 'Not signed in: nothing is blocked')
    await said('note', 'Signed out.')
    expect(shown('connections')).toBeNull()
    expect(on.cybond.live).toBe(false)
  })

  it('points to Connected apps when Cybond could not be told', async () => {
    on.cybond.overrides.set(REVOKE_PATH, () => Promise.reject(new TypeError('Failed to fetch')))
    await openSignedIn()
    byId('sign-out').click()
    await said('note', /^Signed out here\. Cybond could not be told/)
    expect(shown('connections')).toBe('Open Connected apps in Cybond')
    expect(byId('connections-link').getAttribute('href')).toBe(
      'https://cybond.crawfordyoung.dev/settings#connected-apps',
    )
  })

  it('asks for a new sign-in when Cybond ended this one, and keeps the list', async () => {
    on.cybond.live = false
    await openSignedIn()
    byId('check').click()
    await said('account', 'Signed out by Cybond')
    expect(shown('problem')).toMatch(/Sign in again/)
    expect(shown('sign-in')).toBe('Sign in again')
    expect(shown('check')).toBeNull()
    expect(shown('sign-out')).toBe('Sign out')
    expect(shown('checked')).toBe(`Last checked ${time('10:00')}`)
    expect(rows()).toHaveLength(2)
  })
})

describe('the list of sites', () => {
  it('shows each site, its state and what opens it, with the way to change them', async () => {
    await openSignedIn()
    expect(row(0)).toBe('games.example Always blocked No site access Allow access')
    expect(row(1)).toBe(
      `video.example Blocked until ${time('12:00')} (next: Puzzles) ` +
        'Opens during: Puzzles, Gym No site access Allow access',
    )
    expect(shown('empty')).toBeNull()
    expect(byId('settings').getAttribute('href')).toBe(
      'https://cybond.crawfordyoung.dev/settings#site-blocking',
    )
  })

  it('says when no site is listed', async () => {
    on.cybond.list = listOf([])
    await openSignedIn()
    expect(shown('empty')).toBe('No sites are on your list yet.')
    expect(shown('access')).toBeNull()
  })

  it('says nothing of the list before the first one came', async () => {
    on.cybond.overrides.set(LIST_PATH, () => new Response(null, { status: 503 }))
    await open('options')
    await said('sign-in', 'Sign in to Cybond')
    byId('sign-in').click()
    await said('problem', /^Cybond had a fault/)
    expect(shown('checked')).toBe('Not checked yet')
    expect(shown('sites')).toBeNull()
  })

  it('brings a new list when asked', async () => {
    await openSignedIn()
    on.cybond.list = listOf([{ domain: 'news.example', titles: [] }])
    byId('check').click()
    await said('note', 'The list is up to date.')
    expect(rows()).toHaveLength(1)
  })

  it('pauses when the stored list cannot be read', async () => {
    await openSignedIn()
    on.chrome.area.items.list = { rules: 'none' }
    await open('options')
    await said('problem', /^The stored list cannot be read/)
    expect(shown('sites')).toBeNull()
    expect(shown('checked')).toBeNull()
    byId('pause').click()
    await said('paused', `All blocking is paused until ${time('10:15')}`)
    expect(shown('pause')).toBeNull()
  })

  it('says why a check brought none, and pauses', async () => {
    await openSignedIn()
    expect(shown('pause')).toBeNull()
    on.cybond.overrides.set(LIST_PATH, () => new Response(null, { status: 503 }))
    byId('check').click()
    await said('problem', /had a fault/)
    expect(shown('note')).toBeNull()
    byId('pause').click()
    await said('paused', `All blocking is paused until ${time('10:15')}`)
    expect(shown('pause')).toBeNull()
  })
})

describe('site access', () => {
  it('is asked for one site from its own button', async () => {
    const request = vi.spyOn(on.chrome.permissions, 'request')
    await openSignedIn()
    allowButton('video.example')!.focus()
    allowButton('video.example')!.click()
    await vi.waitFor(() => expect(allowButton('video.example')).toBeNull())
    expect(request.mock.calls).toEqual([[{ origins: [access('video.example')] }]])
    expect(row(1)).not.toContain('No site access')
    expect(document.activeElement).toBe(byId('sites-heading'))
    expect(shown('allow-all')).toBeNull()
  })

  it('is asked for every site that lacks it at once', async () => {
    const request = vi.spyOn(on.chrome.permissions, 'request')
    await openSignedIn()
    byId('allow-all').focus()
    byId('allow-all').click()
    await said('access', null)
    expect(document.activeElement).toBe(byId('sites-heading'))
    expect(request.mock.calls).toEqual([[{ origins: SITES.map(access) }]])
    expect(rows()).toHaveLength(2)
  })

  it('stays asked for when refused, with the focus where it was', async () => {
    on.chrome.grantRequests = false
    await openSignedIn()
    allowButton('games.example')!.focus()
    allowButton('games.example')!.click()
    vi.setSystemTime(at('12:00'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(row(1)).toContain('Open until'))
    expect(document.activeElement).toBe(allowButton('games.example'))
  })
})

it.each([true, false])('has no axe violations (signed in: %s)', async (signedIn) => {
  if (signedIn) await openSignedIn()
  else {
    await open('options')
    await said('sign-in', 'Sign in to Cybond')
  }
  vi.useRealTimers()
  expect(await axe(document.body)).toHaveNoViolations()
})
