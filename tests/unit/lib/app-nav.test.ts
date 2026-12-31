import { describe, expect, it } from 'vitest'
import {
  APP_NAV,
  CHECK_IN_NAV,
  SETTINGS_NAV,
  TEMPLATES_NAV,
  isNavPathActive,
  navItemsFor,
  sidebarNavFor,
} from '@/lib/app-nav'

describe('APP_NAV', () => {
  it('is the five primary destinations, in tab order', () => {
    expect(APP_NAV.map((item) => [item.label, item.href])).toEqual([
      ['Calendar', '/calendar'],
      ['Events', '/events'],
      ['Chat', '/reflections'],
      ['Friends', '/friends'],
      ['Me', '/me'],
    ])
  })

  it('gives every entry an icon', () => {
    for (const item of APP_NAV) expect(item.icon).toBeTruthy()
  })
})

describe('navItemsFor', () => {
  it('keeps Chat active on Reflections, where it lands, and in every chat', () => {
    const chat = navItemsFor(null).find((item) => item.label === 'Chat')
    expect(chat?.activePrefixes).toEqual(['/reflections', '/chat'])
  })

  it('lights exactly one entry, Chat, on Reflections and on each chat route', () => {
    for (const pathname of ['/reflections', '/chat', '/chat/abc']) {
      const lit = sidebarNavFor('ada').filter((item) =>
        isNavPathActive(pathname, item.activePrefixes),
      )
      expect(lit.map((item) => item.label)).toEqual(['Chat'])
    }
  })

  // #804: phones reach Settings and the check-in through Me, so the tab bar's
  // Me reads as current on both.
  // #828: Templates too, which phones reach through a row on Me.
  it('keeps Me active on Tokens, Settings, the check-in, Templates and the member’s own profile', () => {
    const me = navItemsFor('ada').find((item) => item.label === 'Me')
    expect(me?.activePrefixes).toEqual([
      '/me',
      '/tokens',
      '/settings',
      '/check-in',
      '/templates',
      '/u/ada',
    ])
  })

  it('adds no profile prefix for a member with no username', () => {
    const me = navItemsFor(null).find((item) => item.label === 'Me')
    expect(me?.activePrefixes).toEqual(['/me', '/tokens', '/settings', '/check-in', '/templates'])
  })

  it('lights exactly one tab, Me, on Settings, the check-in and Templates', () => {
    for (const pathname of ['/settings', '/check-in', '/templates']) {
      const lit = navItemsFor('ada').filter((item) =>
        isNavPathActive(pathname, item.activePrefixes),
      )
      expect(lit.map((item) => item.label)).toEqual(['Me'])
    }
  })

  it('matches every other entry on its own route only', () => {
    const others = navItemsFor('ada').filter((item) => !['Chat', 'Me'].includes(item.label))
    for (const item of others) expect(item.activePrefixes).toEqual([item.href])
  })
})

describe('sidebarNavFor (cybond-specs#39, #804, #828)', () => {
  it('adds Templates, Goals and the Daily check-in after Events, and Settings last, in the sidebar only', () => {
    expect(sidebarNavFor('ada').map((item) => [item.label, item.href])).toEqual([
      ['Calendar', '/calendar'],
      ['Events', '/events'],
      ['Templates', '/templates'],
      ['Goals', '/goals'],
      ['Daily check-in', '/check-in'],
      ['Chat', '/reflections'],
      ['Friends', '/friends'],
      ['Me', '/me'],
      ['Settings', '/settings'],
    ])
    for (const href of ['/templates', '/goals', '/check-in', '/settings']) {
      expect(APP_NAV.map((item) => item.href)).not.toContain(href)
    }
  })

  it('gives the sidebar-only entries an icon and search words', () => {
    for (const item of [TEMPLATES_NAV, CHECK_IN_NAV, SETTINGS_NAV]) {
      expect(item.icon).toBeTruthy()
      expect(item.keywords.length).toBeGreaterThan(0)
    }
  })

  it('lights the sidebar-only entries on their own pages', () => {
    const items = sidebarNavFor('ada')
    expect(items.find((item) => item.label === 'Templates')?.activePrefixes).toEqual(['/templates'])
    expect(items.find((item) => item.label === 'Goals')?.activePrefixes).toEqual(['/goals'])
    expect(items.find((item) => item.label === 'Daily check-in')?.activePrefixes).toEqual([
      '/check-in',
    ])
    expect(items.find((item) => item.label === 'Settings')?.activePrefixes).toEqual(['/settings'])
  })

  // Settings, the check-in and Templates have their own sidebar entries, so the
  // sidebar's Me gives those paths up; every other entry is as the tab bar has it.
  it('keeps Me off Settings, the check-in and Templates, and the other tab entries as navItemsFor has them', () => {
    const items = sidebarNavFor('ada')
    expect(items.find((item) => item.label === 'Me')?.activePrefixes).toEqual([
      '/me',
      '/tokens',
      '/u/ada',
    ])
    const sidebarOnly = ['Templates', 'Goals', 'Daily check-in', 'Settings', 'Me']
    expect(items.filter((item) => !sidebarOnly.includes(item.label))).toEqual(
      navItemsFor('ada').filter((item) => item.label !== 'Me'),
    )
  })

  it('lights exactly one sidebar entry on every page it names', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['/settings', 'Settings'],
      ['/check-in', 'Daily check-in'],
      ['/templates', 'Templates'],
      ['/tokens', 'Me'],
      ['/me', 'Me'],
      ['/u/ada', 'Me'],
      ['/goals/abc', 'Goals'],
    ]
    for (const [pathname, label] of cases) {
      const lit = sidebarNavFor('ada').filter((item) =>
        isNavPathActive(pathname, item.activePrefixes),
      )
      expect(lit.map((item) => item.label)).toEqual([label])
    }
  })
})

describe('isNavPathActive', () => {
  it('matches a prefix exactly or as a parent segment', () => {
    expect(isNavPathActive('/chat', ['/chat'])).toBe(true)
    expect(isNavPathActive('/chat/abc', ['/chat', '/reflections'])).toBe(true)
    expect(isNavPathActive('/reflections', ['/chat', '/reflections'])).toBe(true)
  })

  it('never matches a longer sibling segment', () => {
    expect(isNavPathActive('/u/adam', ['/u/ada'])).toBe(false)
    expect(isNavPathActive('/eventsx', ['/events'])).toBe(false)
  })

  it('matches nothing for an unrelated path', () => {
    expect(isNavPathActive('/friends', ['/me', '/tokens'])).toBe(false)
  })
})
