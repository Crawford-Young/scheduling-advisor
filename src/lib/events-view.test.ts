import { describe, expect, it } from 'vitest'
import {
  DEFAULT_EVENTS_VIEW,
  EVENTS_GROUP_LIMIT,
  EVENTS_PATH,
  MAX_EVENTS_SEARCH_LENGTH,
  eventsViewHref,
  hasActiveFilters,
  parseEventsView,
  type EventsView,
} from './events-view'

const DEFAULTS: EventsView = {
  q: '',
  type: 'all',
  tracking: 'all',
  // Past opens on request only (#802): its rows are read then.
  past: false,
}

describe('parseEventsView', () => {
  it('is every default for an empty query', () => {
    expect(parseEventsView({})).toEqual(DEFAULTS)
    expect(DEFAULT_EVENTS_VIEW).toEqual(DEFAULTS)
  })

  it('reads every known value', () => {
    expect(parseEventsView({ q: 'run', type: 'one-off', tracking: 'tracked', past: '1' })).toEqual({
      q: 'run',
      type: 'one-off',
      tracking: 'tracked',
      past: true,
    })
    expect(parseEventsView({ type: 'repeating', tracking: 'untracked' })).toEqual({
      ...DEFAULTS,
      type: 'repeating',
      tracking: 'untracked',
    })
  })

  it('falls back to the default for any unknown value, field by field', () => {
    expect(parseEventsView({ type: 'habits', tracking: 'yes', past: 'true', q: 'gym' })).toEqual({
      ...DEFAULTS,
      q: 'gym',
    })
  })

  it('a repeated param is the default, never one of its values', () => {
    expect(
      parseEventsView({ q: ['a', 'b'], type: ['one-off', 'repeating'], past: ['1', '1'] }),
    ).toEqual(DEFAULTS)
  })

  it('trims the search and caps its length', () => {
    expect(parseEventsView({ q: '  stretch  ' }).q).toBe('stretch')
    const long = 'x'.repeat(MAX_EVENTS_SEARCH_LENGTH + 20)
    expect(parseEventsView({ q: long }).q).toHaveLength(MAX_EVENTS_SEARCH_LENGTH)
  })

  it('ignores params it does not own, the retired sort and paging ones included', () => {
    expect(parseEventsView({ all: '1', edit: 'x', sort: 'title', dir: 'desc', page: '2' })).toEqual(
      DEFAULTS,
    )
  })
})

describe('eventsViewHref', () => {
  it('is the bare path for the default view', () => {
    expect(eventsViewHref(DEFAULTS)).toBe('/events')
    expect(EVENTS_PATH).toBe('/events')
  })

  it('names only what differs from the default', () => {
    expect(eventsViewHref({ ...DEFAULTS, tracking: 'tracked' })).toBe('/events?tracking=tracked')
    expect(eventsViewHref({ ...DEFAULTS, past: true })).toBe('/events?past=1')
  })

  it('round-trips through the parser, encoding the search', () => {
    const view: EventsView = { q: 'a&b c', type: 'repeating', tracking: 'untracked', past: true }
    const href = eventsViewHref(view)
    expect(href).toBe('/events?q=a%26b+c&type=repeating&tracking=untracked&past=1')
    const params = Object.fromEntries(new URL(href, 'https://x.test').searchParams)
    expect(parseEventsView(params)).toEqual(view)
  })
})

describe('hasActiveFilters', () => {
  it('is true when a search or a filter narrows the list', () => {
    expect(hasActiveFilters(DEFAULTS)).toBe(false)
    expect(hasActiveFilters({ ...DEFAULTS, past: true })).toBe(false)
    expect(hasActiveFilters({ ...DEFAULTS, q: 'x' })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULTS, type: 'one-off' })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULTS, tracking: 'untracked' })).toBe(true)
  })
})

describe('EVENTS_GROUP_LIMIT', () => {
  it('bounds each group to a few hundred rows', () => {
    expect(EVENTS_GROUP_LIMIT).toBe(200)
  })
})
