import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createBlocker, type Blocker } from './blocker'
import { FakeLocks, fakeChrome, type FakeChrome } from './test-support/fake-chrome'
import { FakeCybond } from './test-support/fake-cybond'
import { at, listOf, windowOf } from './test-support/lists'

const SITE = 'video.example'
const ALWAYS = 'games.example'
const CYBOND = 'https://cybond.crawfordyoung.dev/*'
const LIST_PATH = '/api/site-blocking'
const TOKEN_PATH = '/api/oauth/token'
const REVOKE_PATH = '/api/oauth/revoke'
const ISS = 'https://cybond.crawfordyoung.dev'

let now: number
let chrome: FakeChrome
let cybond: FakeCybond
let locks: FakeLocks
let blocker: Blocker

/** A service worker started afresh: nothing but the browser's own keeping survives. */
function wake(): Blocker {
  return createBlocker({ chrome, fetch: cybond.fetch, locks, now: () => now })
}

beforeEach(() => {
  now = at('10:00')
  chrome = fakeChrome()
  cybond = new FakeCybond()
  cybond.list = listOf(
    [
      { domain: SITE, titles: ['Puzzles'] },
      { domain: ALWAYS, titles: [] },
    ],
    [windowOf('12:00', '13:00', 'Puzzles')],
  )
  locks = new FakeLocks()
  blocker = wake()
  chrome.webAuthFlow = async (url) => {
    const query = new URL(url).searchParams
    const answer = new URLSearchParams({ code: 'c1', state: query.get('state')!, iss: ISS })
    return `${query.get('redirect_uri')}?${answer.toString()}`
  }
})

/** The sites the browser blocks now. */
const blocked = () => [
  ...new Set(chrome.rules.flatMap(({ condition }) => condition.requestDomains ?? [])),
]
const stored = (key: string) => chrome.area.items[key]
const fail = (path: string, status: number, body: unknown = {}) =>
  cybond.overrides.set(path, () => Response.json(body, { status }))
const goOffline = () => {
  for (const path of [LIST_PATH, TOKEN_PATH, REVOKE_PATH]) {
    cybond.overrides.set(path, () => Promise.reject(new TypeError('Failed to fetch')))
  }
}

describe('before a sign-in', () => {
  it('blocks nothing and asks Cybond nothing', async () => {
    await blocker.check()
    expect(chrome.rules).toEqual([])
    expect(cybond.seen).toEqual([])
    expect(await blocker.snapshot()).toEqual({
      account: 'signedOut',
      sites: [],
      checkedAt: null,
      problem: null,
      pausedUntil: null,
      changesAt: null,
      held: false,
    })
  })
})

describe('signing in', () => {
  it('keeps the tokens in trusted storage, reads the list and blocks at once', async () => {
    expect(await blocker.signIn()).toBe('done')
    expect(stored('session')).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' })
    expect(blocked()).toEqual([SITE, ALWAYS])
    expect(await blocker.snapshot()).toEqual({
      account: 'signedIn',
      sites: [
        {
          domain: SITE,
          titles: ['Puzzles'],
          status: { kind: 'waiting', opensAt: at('12:00'), title: 'Puzzles' },
          allowed: false,
        },
        { domain: ALWAYS, titles: [], status: { kind: 'always' }, allowed: false },
      ],
      checkedAt: at('10:00'),
      problem: null,
      pausedUntil: null,
      changesAt: at('12:00'),
      held: false,
    })
  })

  it('leaves everything as it was when the window is closed', async () => {
    chrome.webAuthFlow = () => Promise.reject(new Error('The user did not approve access.'))
    expect(await blocker.signIn()).toBe('unfinished')
    chrome.webAuthFlow = () => Promise.resolve(undefined)
    expect(await blocker.signIn()).toBe('unfinished')
    expect(chrome.area.items).toEqual({})
  })

  it('leaves everything as it was when consent is refused', async () => {
    chrome.webAuthFlow = async (url) => {
      const query = new URL(url).searchParams
      return `${query.get('redirect_uri')}?error=access_denied&state=${query.get('state')}&iss=${ISS}`
    }
    expect(await blocker.signIn()).toBe('unfinished')
    expect(cybond.seen).toEqual([])
  })

  it('says why when Cybond does not issue tokens', async () => {
    cybond.planActive = false
    expect(await blocker.signIn()).toBe('plan')
    expect(stored('session')).toBeUndefined()
  })

  it('opens one window for two presses, and none when signed in already', async () => {
    let opened = 0
    const flow = chrome.webAuthFlow
    chrome.webAuthFlow = (url) => {
      opened += 1
      return flow(url)
    }
    expect(await Promise.all([blocker.signIn(), blocker.signIn()])).toEqual(['done', 'done'])
    expect(await blocker.signIn()).toBe('done')
    expect(opened).toBe(1)
  })

  it('opens no window while the browser withholds access to Cybond', async () => {
    chrome.origins.delete(CYBOND)
    expect(await blocker.signIn()).toBe('access')
    expect(cybond.seen).toEqual([])
  })
})

describe('signed in', () => {
  beforeEach(async () => {
    await blocker.signIn()
    cybond.seen.length = 0
  })

  it('opens a site at the start of its event and blocks it at the end', async () => {
    for (const [time, sites] of [
      ['11:59', [SITE, ALWAYS]],
      ['12:00', [ALWAYS]],
      ['12:59', [ALWAYS]],
      ['13:00', [SITE, ALWAYS]],
    ] as const) {
      now = at(time)
      await wake().apply()
      expect(blocked(), time).toEqual(sites)
    }
  })

  it('sets an alarm for the next edge, and none when nothing is ahead', async () => {
    expect(chrome.alarmTimes.get('edge')).toEqual({ when: at('12:00') })
    now = at('12:00')
    await blocker.apply()
    expect(chrome.alarmTimes.get('edge')).toEqual({ when: at('13:00') })
    now = at('13:00')
    await blocker.apply()
    expect(chrome.alarmTimes.has('edge')).toBe(false)
  })

  it('takes a changed list at the next check', async () => {
    cybond.list = listOf([{ domain: 'news.example', titles: [] }])
    now = at('10:05')
    await blocker.check()
    expect(blocked()).toEqual(['news.example'])
    expect(await blocker.snapshot()).toMatchObject({ checkedAt: at('10:05'), problem: null })
  })

  it('shows its own page only for a site it was given access to', async () => {
    chrome.origins.add(`*://*.${SITE}/*`)
    await blocker.apply()
    const actions = chrome.rules
      .filter(({ condition }) => condition.requestDomains)
      .map(({ condition, action }) => [condition.requestDomains?.[0], action.type])
    expect(actions).toEqual([
      [SITE, 'redirect'],
      [ALWAYS, 'block'],
    ])
    expect((await blocker.snapshot()).sites.map(({ allowed }) => allowed)).toEqual([true, false])
  })

  it('gives back the access to a site that left the list, and to no other', async () => {
    chrome.origins.add(`*://*.${SITE}/*`).add('*://*.gone.example/*')
    await blocker.apply()
    expect([...chrome.origins]).toEqual([CYBOND, `*://*.${SITE}/*`])
  })

  describe('refreshing', () => {
    it('refreshes a token about to end before using it, and stores the new pair first', async () => {
      now = at('10:29') + 1
      const order: string[] = []
      chrome.area.onSet = (items) => {
        if ('session' in items) order.push('stored')
      }
      cybond.overrides.set(LIST_PATH, () => {
        order.push('used')
        return Response.json(cybond.list)
      })
      await blocker.check()
      expect(order).toEqual(['stored', 'used'])
      expect(stored('session')).toMatchObject({ refreshToken: 'refresh-3' })
      expect(cybond.count(TOKEN_PATH)).toBe(1)
    })

    it('tries one refresh when a token is refused, then reads again', async () => {
      cybond.expired = true
      await blocker.check()
      expect(cybond.seen.map(({ path }) => path)).toEqual([LIST_PATH, TOKEN_PATH, LIST_PATH])
      expect(await blocker.snapshot()).toMatchObject({ account: 'signedIn', problem: null })
    })

    it('never spends one refresh token twice, however many ask at once', async () => {
      now = at('10:40')
      const other = wake()
      await Promise.all([blocker.check(), other.check(), blocker.check(), other.check()])
      expect(cybond.live).toBe(true)
      expect(cybond.count(TOKEN_PATH)).toBe(1)
      expect((await blocker.snapshot()).problem).toBeNull()
    })

    it('spends no refresh token whose answer the browser would withhold', async () => {
      now = at('10:40')
      chrome.origins.delete(CYBOND)
      await blocker.check()
      expect(cybond.seen).toEqual([])
      expect(await blocker.snapshot()).toMatchObject({ account: 'signedIn', problem: 'access' })
    })

    it('asks once, not in a loop, when a fresh token is refused too', async () => {
      fail(LIST_PATH, 401)
      await blocker.check()
      expect(cybond.count(TOKEN_PATH)).toBe(1)
      expect(cybond.count(LIST_PATH)).toBe(2)
      expect((await blocker.snapshot()).account).toBe('expired')
    })

    it('does not refresh a second time when a token it just got is refused', async () => {
      fail(LIST_PATH, 401)
      now = at('10:40')
      await blocker.check()
      expect(cybond.count(TOKEN_PATH)).toBe(1)
      expect(cybond.count(LIST_PATH)).toBe(1)
    })
  })

  describe('when Cybond ends the sign-in', () => {
    beforeEach(async () => {
      cybond.live = false
      now = at('10:05')
      await blocker.check()
    })

    it('drops the tokens, says so and keeps the last list blocking', async () => {
      expect(stored('session')).toBeNull()
      expect(await wake().snapshot()).toMatchObject({
        account: 'expired',
        problem: 'signIn',
        checkedAt: at('10:00'),
      })
      expect(blocked()).toEqual([SITE, ALWAYS])
    })

    it('still opens the site during the event it knows of, asking Cybond nothing', async () => {
      cybond.seen.length = 0
      now = at('12:30')
      await wake().check()
      expect(blocked()).toEqual([ALWAYS])
      expect(cybond.seen).toEqual([])
    })

    it('starts over with a new sign-in', async () => {
      expect(await blocker.signIn()).toBe('done')
      expect(await blocker.snapshot()).toMatchObject({ account: 'signedIn', problem: null })
    })
  })

  describe('when no new list comes', () => {
    const FAULTS = [
      ['offline', goOffline],
      ['server', () => fail(LIST_PATH, 500)],
      ['server', () => fail(LIST_PATH, 503)],
      ['server', () => fail(LIST_PATH, 200, { surprise: true })],
      ['busy', () => fail(LIST_PATH, 429)],
      ['plan', () => (cybond.planActive = false)],
      ['signIn', () => (cybond.live = false)],
      ['access', () => chrome.origins.delete(CYBOND)],
    ] as const

    it.each(FAULTS)('keeps the last windows, then stays blocked (%s)', async (problem, fault) => {
      fault()
      now = at('12:30')
      await blocker.check()
      expect(blocked()).toEqual([ALWAYS])
      now = at('13:00')
      await wake().check()
      expect(blocked()).toEqual([SITE, ALWAYS])
      const snapshot = await blocker.snapshot()
      expect(snapshot).toMatchObject({ problem, checkedAt: at('10:00') })
      expect(snapshot.sites[0]?.status).toEqual({ kind: 'closed' })
    })

    it.each(FAULTS)('can pause everything for 15 minutes, once asked (%s)', async (_, fault) => {
      fault()
      await blocker.check()
      expect(await blocker.pause()).toMatchObject({
        pausedUntil: at('10:15'),
        changesAt: at('10:15'),
      })
      expect(chrome.rules).toEqual([])
      expect(chrome.alarmTimes.get('edge')).toEqual({ when: at('10:15') })
      now = at('10:14')
      await wake().check()
      expect(chrome.rules).toEqual([])
      now = at('10:15')
      await wake().apply()
      expect(blocked()).toEqual([SITE, ALWAYS])
      expect((await blocker.snapshot()).pausedUntil).toBeNull()
    })

    it('keeps the sign-in over a lapsed plan, at the list and at a refresh', async () => {
      cybond.planActive = false
      await blocker.check()
      now = at('10:40')
      await blocker.check()
      expect(await blocker.snapshot()).toMatchObject({ account: 'signedIn', problem: 'plan' })
      cybond.planActive = true
      await blocker.check()
      expect(await blocker.snapshot()).toMatchObject({ problem: null, checkedAt: at('10:40') })
    })

    it('never pauses for longer than 15 minutes when the clock is set back', async () => {
      goOffline()
      await blocker.check()
      await blocker.pause()
      now = at('09:00')
      await blocker.apply()
      expect(blocked()).toEqual([SITE, ALWAYS])
    })
  })

  it('offers no pause while Cybond answers', async () => {
    expect((await blocker.pause()).pausedUntil).toBeNull()
    expect(blocked()).toEqual([SITE, ALWAYS])
  })

  describe('signing out', () => {
    it('clears the sign-in, the list, the rules and the site access, and tells Cybond', async () => {
      chrome.origins.add(`*://*.${SITE}/*`)
      expect(await blocker.signOut()).toBe('done')
      expect(chrome.area.items).toEqual({})
      expect(chrome.rules).toEqual([])
      expect(chrome.alarmTimes.has('edge')).toBe(false)
      expect([...chrome.origins]).toEqual([CYBOND])
      expect(cybond.seen.map(({ path }) => path)).toEqual([REVOKE_PATH])
      expect((await blocker.snapshot()).account).toBe('signedOut')
    })

    it('stops blocking first, and says when Cybond could not be told', async () => {
      goOffline()
      expect(await blocker.signOut()).toBe('unconfirmed')
      expect(chrome.rules).toEqual([])
      expect(chrome.area.items).toEqual({})
    })

    it('stops the last list blocking after Cybond ended the sign-in', async () => {
      cybond.live = false
      await blocker.check()
      cybond.seen.length = 0
      expect(await blocker.signOut()).toBe('done')
      expect(chrome.rules).toEqual([])
      expect(cybond.seen).toEqual([])
    })

    it.each([
      ['a read', LIST_PATH, () => Response.json(cybond.list), at('10:05')],
      ['a refresh', TOKEN_PATH, () => new Response(null, { status: 500 }), at('10:40')],
    ] as const)('is not undone by %s still in the air', async (_, path, answer, time) => {
      now = time
      let release = (): void => undefined
      const waiting = new Promise<void>((resolve) => {
        cybond.overrides.set(path, async () => {
          resolve()
          await new Promise<void>((go) => (release = go))
          return answer()
        })
      })
      const check = blocker.check()
      await waiting
      expect(await blocker.signOut()).toBe('done')
      release()
      await check
      expect(chrome.area.items).toEqual({})
      expect(chrome.rules).toEqual([])
    })

    it('is not undone by a refresh that succeeds after it', async () => {
      now = at('10:40')
      const token = Response.json({
        access_token: 'late',
        refresh_token: 'late',
        expires_in: 1800,
        token_type: 'Bearer',
      })
      cybond.overrides.set(TOKEN_PATH, async () => {
        await blocker.signOut()
        return token
      })
      await blocker.check()
      expect(chrome.area.items).toEqual({})
      expect(cybond.count(LIST_PATH)).toBe(0)
    })
  })

  describe('damaged storage', () => {
    const damageList = () => {
      chrome.area.items.list = { rules: 'none' }
    }
    /** Whether the browser lets every request through, over the rules it keeps. */
    const allOpen = () => {
      const top = Math.max(...chrome.rules.map(({ priority }) => priority))
      return chrome.rules.some(
        ({ priority, action, condition: { resourceTypes, ...only } }) =>
          action.type === 'allow' &&
          priority === top &&
          resourceTypes.includes('main_frame') &&
          resourceTypes.includes('xmlhttprequest') &&
          Object.keys(only).length === 0,
      )
    }

    it.each([
      ['before a check', () => Promise.resolve(), null],
      [
        'after one that brought no list',
        async () => {
          goOffline()
          await blocker.check()
        },
        'offline',
      ],
    ] as const)(
      'pauses without a readable list, then blocks again (%s)',
      async (_, act, problem) => {
        damageList()
        await act()
        expect(await blocker.snapshot()).toMatchObject({ held: true, problem, checkedAt: null })
        expect(allOpen()).toBe(false)
        expect(await blocker.pause()).toMatchObject({
          held: true,
          pausedUntil: at('10:15'),
          changesAt: at('10:15'),
        })
        expect(allOpen()).toBe(true)
        expect(chrome.alarmTimes.get('edge')).toEqual({ when: at('10:15') })
        // Asked again, it does not add a second one.
        await wake().apply()
        expect(allOpen()).toBe(true)
        now = at('10:15')
        await wake().apply()
        expect(allOpen()).toBe(false)
        expect(blocked()).toEqual([SITE, ALWAYS])
        expect(chrome.alarmTimes.has('edge')).toBe(false)
      },
    )

    it('takes the next list over a pause as over any other', async () => {
      damageList()
      await blocker.pause()
      await blocker.check()
      expect(await blocker.snapshot()).toMatchObject({ held: false, pausedUntil: at('10:15') })
      expect(chrome.rules).toEqual([])
      now = at('10:15')
      await blocker.apply()
      expect(blocked()).toEqual([SITE, ALWAYS])
    })

    it('has nothing to pause when nothing was blocked', async () => {
      chrome.rules = []
      damageList()
      expect(await blocker.pause()).toMatchObject({ held: false, pausedUntil: null })
    })

    it('keeps the browser rules in place until the list is read again', async () => {
      chrome.area.items.list = { rules: 'none' }
      await wake().apply()
      expect(blocked()).toEqual([SITE, ALWAYS])
      await wake().check()
      expect((await blocker.snapshot()).sites).toHaveLength(2)
    })

    it('asks for a new sign-in when the tokens cannot be read, and keeps blocking', async () => {
      chrome.area.items.session = 'gone'
      await wake().check()
      expect(await blocker.snapshot()).toMatchObject({ account: 'expired', problem: 'signIn' })
      expect(blocked()).toEqual([SITE, ALWAYS])
      expect((await blocker.pause()).pausedUntil).toBe(at('10:15'))
    })
  })

  describe('a page that opened without the rules seeing it', () => {
    beforeEach(() => chrome.origins.add(`*://*.${SITE}/*`))

    it('goes to the blocked page while its site is blocked', async () => {
      await blocker.guardTab(7, `https://www.${SITE}/watch?v=secret`)
      expect(chrome.openedTabs).toEqual([
        { tabId: 7, url: `chrome-extension://${chrome.runtime.id}/blocked.html?site=${SITE}` },
      ])
    })

    it.each([
      ['another site', 'https://other.example/'],
      ['Cybond', 'https://cybond.crawfordyoung.dev/calendar'],
      ['the blocked page itself', `chrome-extension://x/blocked.html?site=${SITE}`],
    ])('leaves %s alone', async (_, url) => {
      await blocker.guardTab(7, url)
      expect(chrome.openedTabs).toEqual([])
    })

    it('goes there when its window ends, and every other tab stays', async () => {
      now = at('12:30')
      await blocker.apply()
      chrome.shownTabs = [
        { id: 1, url: 'https://cybond.crawfordyoung.dev/calendar' },
        { id: 2, url: `https://${SITE}/` },
        // A site without access: the browser does not say what the tab shows.
        { id: 3 },
        { url: `https://${SITE}/` },
        { id: 4, url: `https://www.${SITE}/watch` },
      ]
      await blocker.apply()
      expect(chrome.openedTabs).toEqual([])
      // One closed meanwhile keeps no other from moving.
      const update = chrome.tabs.update
      vi.spyOn(chrome.tabs, 'update').mockImplementation((tabId, properties) =>
        tabId === 2 ? Promise.reject(new Error('No tab with id: 2.')) : update(tabId, properties),
      )
      now = at('13:00')
      await blocker.apply()
      expect(chrome.openedTabs).toEqual([
        { tabId: 4, url: `chrome-extension://${chrome.runtime.id}/blocked.html?site=${SITE}` },
      ])
    })

    it('leaves every site alone once signed out', async () => {
      await blocker.signOut()
      await blocker.guardTab(7, `https://${SITE}/`)
      expect(chrome.openedTabs).toEqual([])
    })

    it('leaves an open site alone, during its event and during a pause', async () => {
      now = at('12:30')
      await blocker.guardTab(7, `https://${SITE}/`)
      now = at('13:00')
      goOffline()
      await blocker.check()
      await blocker.pause()
      await blocker.guardTab(7, `https://${SITE}/`)
      expect(chrome.openedTabs).toEqual([])
    })
  })
})
