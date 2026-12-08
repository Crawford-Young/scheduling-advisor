import { describe, expect, it } from 'vitest'
import { APP_NAV, isNavPathActive, navItemsFor, sidebarNavFor } from '@/lib/app-nav'

describe('APP_NAV', () => {
  it('is the five primary destinations, in tab order', () => {
    expect(APP_NAV.map((item) => [item.label, item.href])).toEqual([
      ['Calendar', '/calendar'],
      ['Events', '/events'],
      ['Cy', '/reflections'],
      ['Friends', '/friends'],
      ['Me', '/me'],
    ])
  })

  it('gives every entry an icon', () => {
    for (const item of APP_NAV) expect(item.icon).toBeTruthy()
  })
})

describe('navItemsFor', () => {
  it('keeps Cy active on Reflections, where it lands, and in every chat', () => {
    const cy = navItemsFor(null).find((item) => item.label === 'Cy')
    expect(cy?.activePrefixes).toEqual(['/reflections', '/chat'])
  })

  it('lights exactly one entry, Cy, on Reflections and on each chat route', () => {
    for (const pathname of ['/reflections', '/chat', '/chat/abc']) {
      const lit = sidebarNavFor('ada').filter((item) =>
        isNavPathActive(pathname, item.activePrefixes),
      )
      expect(lit.map((item) => item.label)).toEqual(['Cy'])
    }
  })

  it('keeps Me active on Tokens, Settings and the member’s own profile', () => {
    const me = navItemsFor('ada').find((item) => item.label === 'Me')
    expect(me?.activePrefixes).toEqual(['/me', '/tokens', '/settings', '/u/ada'])
  })

  it('adds no profile prefix for a member with no username', () => {
    const me = navItemsFor(null).find((item) => item.label === 'Me')
    expect(me?.activePrefixes).toEqual(['/me', '/tokens', '/settings'])
  })

  it('matches every other entry on its own route only', () => {
    const others = navItemsFor('ada').filter((item) => !['Cy', 'Me'].includes(item.label))
    for (const item of others) expect(item.activePrefixes).toEqual([item.href])
  })
})

describe('sidebarNavFor (cybond-specs#39)', () => {
  it('adds Goals after Events, in the sidebar only', () => {
    expect(sidebarNavFor('ada').map((item) => [item.label, item.href])).toEqual([
      ['Calendar', '/calendar'],
      ['Events', '/events'],
      ['Goals', '/goals'],
      ['Cy', '/reflections'],
      ['Friends', '/friends'],
      ['Me', '/me'],
    ])
    expect(APP_NAV.map((item) => item.href)).not.toContain('/goals')
  })

  it('lights Goals on every goal page and keeps the tab entries as navItemsFor has them', () => {
    const items = sidebarNavFor('ada')
    expect(items.find((item) => item.label === 'Goals')?.activePrefixes).toEqual(['/goals'])
    expect(items.filter((item) => item.label !== 'Goals')).toEqual(navItemsFor('ada'))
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
