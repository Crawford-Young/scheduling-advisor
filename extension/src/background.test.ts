import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from 'zod'
import { FakeLocks, fakeChrome, type FakeChrome } from './test-support/fake-chrome'
import { FakeCybond } from './test-support/fake-cybond'
import { at, listOf, windowOf } from './test-support/lists'
import { blockingState } from './test-support/stored'

const SITE = 'video.example'
const LIST_PATH = '/api/site-blocking'

let chrome: FakeChrome
let cybond: FakeCybond

/** Starts the service worker, as the browser does on any event it listens to. */
async function start(): Promise<void> {
  vi.resetModules()
  await import('./background')
}

const lists = () => cybond.count(LIST_PATH)
const blocksSite = () =>
  chrome.rules.some(({ condition }) => condition.requestDomains?.includes(SITE) ?? false)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: at('10:00') })
  chrome = fakeChrome()
  cybond = new FakeCybond()
  cybond.list = listOf(
    [{ domain: SITE, titles: ['Puzzles'] }],
    [windowOf('12:00', '13:00', 'Puzzles')],
  )
  Object.assign(chrome.area.items, blockingState(cybond, at('10:00')))
  vi.stubGlobal('chrome', chrome)
  vi.stubGlobal('fetch', cybond.fetch)
  vi.stubGlobal('navigator', { locks: new FakeLocks() })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the service worker, each time it starts', () => {
  it('rebuilds the rules from what is stored, asking Cybond nothing', async () => {
    await start()
    await vi.waitFor(() => expect(blocksSite()).toBe(true))
    expect(chrome.alarmTimes.get('edge')).toEqual({ when: at('12:00') })
    expect(lists()).toBe(0)
  })

  it('closes the storage to everything but the extension itself', async () => {
    await start()
    expect(chrome.area.accessLevel).toBe('TRUSTED_CONTEXTS')
  })

  it('sets the five minute check once, so waking does not put it off', async () => {
    await start()
    await vi.waitFor(() => expect(chrome.alarmTimes.get('check')).toEqual({ periodInMinutes: 5 }))
    const create = vi.spyOn(chrome.alarms, 'create')
    await start()
    await vi.waitFor(() => expect(create).toHaveBeenCalled())
    expect(create.mock.calls.map(([name]) => name)).not.toContain('check')
  })

  it('sets the check anew when a clock set back left it far ahead', async () => {
    await start()
    await vi.waitFor(() => expect(chrome.alarmDue.get('check')).toBe(at('10:05')))
    vi.setSystemTime(at('08:00'))
    await start()
    await vi.waitFor(() => expect(chrome.alarmDue.get('check')).toBe(at('08:05')))
  })

  it('moves a tab the browser brought back to the blocked page, with Cybond out of reach', async () => {
    cybond.overrides.set(LIST_PATH, () => Promise.reject(new TypeError('Failed to fetch')))
    chrome.origins.add(`*://*.${SITE}/*`)
    vi.setSystemTime(at('12:30'))
    await start()
    await vi.waitFor(() => expect(chrome.alarmTimes.get('edge')).toEqual({ when: at('13:00') }))
    expect(blocksSite()).toBe(false)

    // Closed inside the window and opened after its end: the tab loads before the worker runs.
    chrome.shownTabs = [{ id: 7, url: `https://${SITE}/` }]
    vi.setSystemTime(at('13:30'))
    await start()
    await vi.waitFor(() =>
      expect(chrome.openedTabs).toEqual([
        { tabId: 7, url: chrome.runtime.getURL(`/blocked.html?site=${SITE}`) },
      ]),
    )
  })

  it('compiles no code, which the extension pages refuse', async () => {
    config({ jitless: false })
    await start()
    await vi.waitFor(() => expect(blocksSite()).toBe(true))
    expect(config().jitless).toBe(true)
  })
})

describe('what makes it check', () => {
  beforeEach(start)

  it('its five minute alarm', async () => {
    chrome.events.alarm.fire({ name: 'check' })
    await vi.waitFor(() => expect(lists()).toBe(1))
  })

  it('a window edge, which moves the rules before Cybond answers', async () => {
    let answer = (): void => undefined
    cybond.overrides.set(
      LIST_PATH,
      () => new Promise((resolve) => (answer = () => resolve(Response.json(cybond.list)))),
    )
    await vi.waitFor(() => expect(blocksSite()).toBe(true))
    vi.setSystemTime(at('12:00'))
    chrome.events.alarm.fire({ name: 'edge' })
    await vi.waitFor(() => expect(lists()).toBe(1))
    expect(blocksSite()).toBe(false)
    answer()
  })

  it('an install, which opens the options page too', async () => {
    chrome.events.installed.fire({ reason: 'install' })
    await vi.waitFor(() => expect(lists()).toBe(1))
    expect(chrome.optionsOpened).toBe(1)
  })

  it('an update, which opens nothing', async () => {
    chrome.events.installed.fire({ reason: 'update' })
    await vi.waitFor(() => expect(lists()).toBe(1))
    expect(chrome.optionsOpened).toBe(0)
  })

  it('a browser start', async () => {
    chrome.events.startup.fire()
    await vi.waitFor(() => expect(lists()).toBe(1))
  })
})

describe('site access', () => {
  it('swaps the plain block for the blocked page when given, and back when taken', async () => {
    await start()
    await vi.waitFor(() => expect(chrome.rules[0]?.action.type).toBe('block'))
    chrome.origins.add(`*://*.${SITE}/*`)
    chrome.events.added.fire()
    await vi.waitFor(() => expect(chrome.rules[0]?.action.type).toBe('redirect'))
    chrome.origins.delete(`*://*.${SITE}/*`)
    chrome.events.removed.fire()
    await vi.waitFor(() => expect(chrome.rules[0]?.action.type).toBe('block'))
  })
})

describe('tabs', () => {
  beforeEach(start)

  it('sends a tab that shows a blocked site to the blocked page', async () => {
    chrome.events.tab.fire(7, { url: `https://www.${SITE}/watch?v=1` })
    await vi.waitFor(() =>
      expect(chrome.openedTabs).toEqual([
        { tabId: 7, url: chrome.runtime.getURL(`/blocked.html?site=${SITE}`) },
      ]),
    )
  })

  it('leaves a tab whose address it is not told', () => {
    expect(() => chrome.events.tab.fire(7, {})).not.toThrow()
    expect(chrome.openedTabs).toEqual([])
  })
})

describe('the toolbar button', () => {
  it('opens the options page', async () => {
    await start()
    chrome.events.clicked.fire()
    expect(chrome.optionsOpened).toBe(1)
  })
})

describe('messages from the pages', () => {
  beforeEach(start)

  it('answers a snapshot, with the rules brought in line with it first', async () => {
    vi.setSystemTime(at('12:30'))
    expect(await chrome.send('snapshot')).toMatchObject({
      account: 'signedIn',
      sites: [{ domain: SITE, status: { kind: 'open' } }],
    })
    expect(blocksSite()).toBe(false)
    expect(lists()).toBe(0)
  })

  it('checks when asked, then answers', async () => {
    vi.setSystemTime(at('10:03'))
    expect(await chrome.send('check')).toMatchObject({ checkedAt: at('10:03') })
    expect(lists()).toBe(1)
  })

  it('pauses, signs out and signs in', async () => {
    expect(await chrome.send('pause')).toMatchObject({ pausedUntil: null })
    expect(await chrome.send('signOut')).toBe('done')
    expect(await chrome.send('signIn')).toBe('unfinished')
  })

  it.each(['restart', 'toString', { type: 'signOut' }, null])(
    'ignores what no page asks (%j)',
    async (message) => {
      expect(await chrome.send(message)).toBeUndefined()
    },
  )

  it('ignores any sender but itself', async () => {
    expect(await chrome.send('signOut', { id: 'someoneelse' })).toBeUndefined()
    expect(await chrome.send('signOut', {})).toBeUndefined()
    expect(chrome.area.items.session).toBeDefined()
  })
})
