import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { at, listOf, windowOf } from './test-support/lists'
import { byId, open, shown, stage, type Stage } from './test-support/page'
import { blockingState } from './test-support/stored'
import { createClock } from './text'

const SITE = 'video.example'
const HOUR_MS = 3_600_000
const THIRTY_DAYS_MS = 720 * HOUR_MS
const LIST_PATH = '/api/site-blocking'
const clock = createClock()

let on: Stage

const openFor = (site = SITE) => open('blocked', `?site=${site}`)
const said = (id: string, words: string | null) => vi.waitFor(() => expect(shown(id)).toBe(words))
const sayTime = (time: string, now = '10:00') => clock.when(at(time), at(now))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: at('10:00') })
  on = stage()
  on.cybond.list = listOf(
    [{ domain: SITE, titles: ['Puzzles'] }],
    [windowOf('12:00', '13:00', 'Puzzles')],
  )
  Object.assign(on.chrome.area.items, blockingState(on.cybond, at('10:00')))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the blocked page', () => {
  it('says when the site opens, during what, and how old the list is', async () => {
    await openFor()
    await said('state', `Blocked until ${sayTime('12:00')} (next: Puzzles)`)
    expect(shown('title')).toBe('video.example is blocked')
    expect(document.title).toBe('video.example is blocked')
    expect(shown('checked')).toBe(`Last checked ${sayTime('10:00')}`)
    expect(shown('problem')).toBeNull()
    expect(shown('open')).toBeNull()
    expect(shown('pause')).toBeNull()
  })

  it('offers the site once its window opens, without a reload, and only by its listed name', async () => {
    await openFor()
    await said('open', null)
    await said('title', 'video.example is blocked')
    await vi.advanceTimersByTimeAsync(at('12:00') - at('10:00'))
    await said('open', 'Open video.example')
    expect(byId('open').getAttribute('href')).toBe('https://video.example/')
    expect(shown('title')).toBe('video.example is open')
  })

  it('waits quietly for a change that is weeks away', async () => {
    const start = at('10:00') + THIRTY_DAYS_MS
    on.cybond.list = listOf(on.cybond.list.rules, [
      {
        start: new Date(start).toISOString(),
        end: new Date(start + HOUR_MS).toISOString(),
        title: 'Puzzles',
      },
    ])
    Object.assign(on.chrome.area.items, blockingState(on.cybond, at('10:00')))
    await openFor()
    await said('title', 'video.example is blocked')
    const asked = vi.spyOn(on.chrome.runtime, 'sendMessage')
    await vi.advanceTimersByTimeAsync(HOUR_MS)
    expect(asked).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(THIRTY_DAYS_MS - HOUR_MS)
    await said('open', 'Open video.example')
  })

  it('pauses when the stored list cannot be read, and offers no way to a site it cannot name', async () => {
    // The worker made its rules before the list was damaged.
    await openFor()
    await said('title', 'video.example is blocked')
    on.chrome.area.items.list = { rules: 'none' }
    await openFor()
    await said('state', 'What was blocked at the last check stays blocked.')
    expect(shown('title')).toBe('This site is blocked')
    expect(shown('problem')).toMatch(/^The stored list cannot be read/)
    expect(shown('checked')).toBeNull()
    byId('pause').focus()
    byId('pause').click()
    await said('state', `All blocking is paused until ${sayTime('10:15')}`)
    expect(shown('title')).toBe('Blocking is paused')
    expect(shown('open')).toBeNull()
    expect(shown('pause')).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(byId('check')))
  })

  it('checks again when asked, and shows a site that opened meanwhile', async () => {
    await openFor()
    await said('title', 'video.example is blocked')
    on.cybond.list = listOf(on.cybond.list.rules, [windowOf('09:30', '11:00', 'Puzzles')])
    byId('check').click()
    await said('open', 'Open video.example')
    expect(on.cybond.count(LIST_PATH)).toBe(1)
  })

  it('takes one click at a time', async () => {
    let answer = (): void => undefined
    on.cybond.overrides.set(
      LIST_PATH,
      () => new Promise((resolve) => (answer = () => resolve(Response.json(on.cybond.list)))),
    )
    await openFor()
    byId('check').click()
    byId('check').click()
    expect(byId('check').getAttribute('aria-disabled')).toBe('true')
    await vi.waitFor(() => expect(on.cybond.count(LIST_PATH)).toBe(1))
    answer()
    await vi.waitFor(() => expect(byId('check').hasAttribute('aria-disabled')).toBe(false))
    expect(on.cybond.count(LIST_PATH)).toBe(1)
  })

  it('says why the list is old, and pauses for 15 minutes', async () => {
    on.cybond.overrides.set(LIST_PATH, () => Promise.reject(new TypeError('Failed to fetch')))
    await openFor()
    await said('title', 'video.example is blocked')
    byId('check').click()
    await said('pause', 'Pause for 15 minutes')
    expect(shown('problem')).toMatch(/could not be reached/)
    byId('pause').click()
    await said('state', `All blocking is paused until ${sayTime('10:15')}`)
    expect(shown('open')).toBe('Open video.example')
    expect(shown('pause')).toBeNull()
    expect(on.chrome.rules).toEqual([])
  })

  it('stays put when the pause comes too late to matter', async () => {
    on.cybond.overrides.set(LIST_PATH, () => Promise.reject(new TypeError('Failed to fetch')))
    await openFor()
    byId('check').click()
    await said('pause', 'Pause for 15 minutes')
    // A check from elsewhere brought the list meanwhile, so there is nothing to bridge.
    on.cybond.overrides.clear()
    await on.chrome.send('check')
    byId('pause').click()
    await said('problem', null)
    await vi.waitFor(() => expect(byId('pause').hasAttribute('aria-disabled')).toBe(false))
    expect(shown('open')).toBeNull()
    expect(shown('state')).toMatch(/^Blocked until/)
  })

  it('looks again when its tab is shown again', async () => {
    await openFor()
    await said('title', 'video.example is blocked')
    vi.setSystemTime(at('12:30'))
    document.dispatchEvent(new Event('visibilitychange'))
    await said('title', 'video.example is open')
  })

  it.each(['?site=other.example', '?site=%3Cb%3Ex', ''])(
    'offers no way to a site that is not listed (%s)',
    async (search) => {
      await open('blocked', search)
      await said('title', 'This site is not blocked')
      expect(shown('open')).toBeNull()
      expect(byId('open').hasAttribute('href')).toBe(false)
    },
  )

  it('has no axe violations', async () => {
    await openFor()
    await said('title', 'video.example is blocked')
    vi.useRealTimers()
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
