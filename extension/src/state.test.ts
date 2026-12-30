import { describe, expect, it } from 'vitest'
import { at, windowOf } from './test-support/lists'
import { fakeStorage } from './test-support/fake-chrome'
import { EMPTY_STATE, clearState, loadState, readBlockedSites, saveState } from './state'

const SESSION = { id: 's1', accessToken: 'a', refreshToken: 'r', expiresAt: at('10:30') }
const LIST = {
  rules: [{ domain: 'video.example', titles: ['Gym'] }],
  windows: [windowOf('12:00', '13:00', 'Gym')],
  fetchedAt: at('10:00'),
}
const FULL = {
  session: SESSION,
  list: LIST,
  lastCheck: { at: at('10:05'), problem: 'offline' },
  pausedUntil: at('10:15'),
} as const

describe('the stored state', () => {
  it('is empty before anything is kept', async () => {
    expect(await loadState(fakeStorage())).toEqual(EMPTY_STATE)
  })

  it('reads back what was kept, part by part', async () => {
    const area = fakeStorage()
    await saveState(area, FULL)
    expect(await loadState(area)).toEqual(FULL)
    await saveState(area, { session: null, pausedUntil: null })
    expect(await loadState(area)).toEqual({ ...FULL, session: null, pausedUntil: null })
  })

  it('keeps nothing after a clear', async () => {
    const area = fakeStorage()
    await saveState(area, FULL)
    await clearState(area)
    expect(area.items).toEqual({})
  })

  it.each([
    ['session', { ...SESSION, refreshToken: 7 }],
    ['session', { ...SESSION, accessToken: '' }],
    ['list', { ...LIST, windows: [{ start: 'noon', end: 'later', title: 'Gym' }] }],
    ['list', { ...LIST, fetchedAt: 'today' }],
    ['lastCheck', { at: 1, problem: 'lost' }],
    ['pausedUntil', 'soon'],
  ] as const)('reads a damaged %s as absent and keeps the rest', async (key, value) => {
    const area = fakeStorage()
    await saveState(area, FULL)
    area.items[key] = value
    expect(await loadState(area)).toEqual({ ...FULL, [key]: null })
  })
})

describe('readBlockedSites', () => {
  it('takes an answer of the shared shape, and leaves out what it does not know', () => {
    const { rules, windows } = LIST
    expect(readBlockedSites({ rules, windows })).toEqual({ rules, windows })
    const more = { later: 1 }
    const wider = {
      rules: rules.map((rule) => ({ ...rule, ...more })),
      windows: windows.map((window) => ({ ...window, ...more })),
      ...more,
    }
    expect(readBlockedSites(wider)).toEqual({ rules, windows })
    expect(readBlockedSites({ rules })).toBeNull()
    expect(readBlockedSites({ rules: [{ domain: 7, titles: [] }], windows })).toBeNull()
    expect(readBlockedSites(undefined)).toBeNull()
  })

  it('leaves out a name no rule may be made for: Cybond itself, or no clean domain', () => {
    const rule = (domain: string) => ({ domain, titles: [] })
    const rules = ['a.example', 'cybond.crawfordyoung.dev', 'crawfordyoung.dev', 'B.example', 'x/y']
    expect(readBlockedSites({ rules: rules.map(rule), windows: [] })?.rules).toEqual([
      rule('a.example'),
    ])
  })

  it('takes a name exactly as sent, a leading www. included', () => {
    const rules = ['www.co.uk', 'www.a.example', 'www.www.b.example'].map((domain) => ({
      domain,
      titles: [],
    }))
    expect(readBlockedSites({ rules, windows: [] })?.rules).toEqual(rules)
  })
})
