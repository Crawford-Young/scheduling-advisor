import { describe, expect, it } from 'vitest'
import { SHOW_ALL_EVENTS_PARAM, isShowAllEvents, showAllEventsHref } from './habits-view'

describe('habits view URL state', () => {
  it('names the query param "all"', () => {
    expect(SHOW_ALL_EVENTS_PARAM).toBe('all')
  })

  it('shows all events only for ?all=1 — anything else is the habits-only default', () => {
    expect(isShowAllEvents('1')).toBe(true)
    for (const value of [undefined, '', '0', 'true', 'yes', ['1', '1']]) {
      expect(isShowAllEvents(value)).toBe(false)
    }
  })

  it('builds the switch target on the current path: ?all=1 when on, the bare path when off', () => {
    expect(showAllEventsHref('/habits', true)).toBe('/habits?all=1')
    expect(showAllEventsHref('/habits', false)).toBe('/habits')
  })
})
