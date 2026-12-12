import { describe, expect, it } from 'vitest'
import {
  DEFAULT_EVENTS_VIEW,
  EVENTS_PATH,
  MAX_EVENTS_SEARCH_LENGTH,
  columnAriaSort,
  eventsViewHref,
  hasActiveFilters,
  pageCountFor,
  parseEventsView,
  patchEventsView,
  sortedBy,
  type EventsView,
} from './events-view'

const DEFAULTS: EventsView = {
  q: '',
  type: 'all',
  tracking: 'all',
  // The page opens on what comes next (#757).
  sort: 'when',
  dir: 'asc',
  page: 1,
}

describe('parseEventsView', () => {
  it('is every default for an empty query', () => {
    expect(parseEventsView({})).toEqual(DEFAULTS)
    expect(DEFAULT_EVENTS_VIEW).toEqual(DEFAULTS)
  })

  it('reads every known value', () => {
    expect(
      parseEventsView({
        q: 'run',
        type: 'one-off',
        tracking: 'tracked',
        sort: 'title',
        dir: 'desc',
        page: '3',
      }),
    ).toEqual({
      q: 'run',
      type: 'one-off',
      tracking: 'tracked',
      sort: 'title',
      dir: 'desc',
      page: 3,
    })
    expect(parseEventsView({ type: 'repeating', tracking: 'untracked', sort: 'type' })).toEqual({
      ...DEFAULTS,
      type: 'repeating',
      tracking: 'untracked',
      sort: 'type',
    })
  })

  it('falls back to the default for any unknown value, field by field', () => {
    expect(
      parseEventsView({ type: 'habits', tracking: 'yes', sort: 'id', dir: 'up', q: 'gym' }),
    ).toEqual({ ...DEFAULTS, q: 'gym' })
  })

  it('a repeated param is the default, never one of its values', () => {
    expect(
      parseEventsView({ q: ['a', 'b'], type: ['one-off', 'repeating'], page: ['2', '3'] }),
    ).toEqual(DEFAULTS)
  })

  it('accepts only a plain positive whole page number', () => {
    for (const page of ['0', '-1', '1.5', 'abc', '', ' 2', '1e3', '999999']) {
      expect(parseEventsView({ page }).page).toBe(1)
    }
    expect(parseEventsView({ page: '12' }).page).toBe(12)
  })

  it('trims the search and caps its length', () => {
    expect(parseEventsView({ q: '  stretch  ' }).q).toBe('stretch')
    const long = 'x'.repeat(MAX_EVENTS_SEARCH_LENGTH + 20)
    expect(parseEventsView({ q: long }).q).toHaveLength(MAX_EVENTS_SEARCH_LENGTH)
  })

  it('ignores params it does not own, like the legacy ?all=1', () => {
    expect(parseEventsView({ all: '1', edit: 'x' })).toEqual(DEFAULTS)
  })
})

describe('eventsViewHref', () => {
  it('is the bare path for the default view', () => {
    expect(eventsViewHref(DEFAULTS)).toBe('/events')
    expect(EVENTS_PATH).toBe('/events')
  })

  it('names only what differs from the default', () => {
    expect(eventsViewHref({ ...DEFAULTS, tracking: 'tracked' })).toBe('/events?tracking=tracked')
    expect(eventsViewHref({ ...DEFAULTS, sort: 'title' })).toBe('/events?sort=title')
    expect(eventsViewHref({ ...DEFAULTS, page: 2, dir: 'desc' })).toBe('/events?dir=desc&page=2')
  })

  it('round-trips through the parser, encoding the search', () => {
    const view: EventsView = {
      q: 'a&b c',
      type: 'repeating',
      tracking: 'untracked',
      sort: 'type',
      dir: 'desc',
      page: 4,
    }
    const href = eventsViewHref(view)
    expect(href).toBe(
      '/events?q=a%26b+c&type=repeating&tracking=untracked&sort=type&dir=desc&page=4',
    )
    const params = Object.fromEntries(new URL(href, 'https://x.test').searchParams)
    expect(parseEventsView(params)).toEqual(view)
  })
})

describe('sortedBy', () => {
  it('a new column sorts ascending from the first page', () => {
    expect(sortedBy({ ...DEFAULTS, dir: 'desc', page: 3 }, 'title')).toEqual({
      ...DEFAULTS,
      sort: 'title',
      dir: 'asc',
      page: 1,
    })
  })

  it('the current column flips direction', () => {
    expect(sortedBy(DEFAULTS, 'when')).toEqual({ ...DEFAULTS, dir: 'desc' })
    expect(sortedBy({ ...DEFAULTS, dir: 'desc', page: 2 }, 'when')).toEqual(DEFAULTS)
  })
})

describe('patchEventsView', () => {
  it('applies the change and returns to the first page', () => {
    expect(patchEventsView({ ...DEFAULTS, page: 5 }, { type: 'one-off' })).toEqual({
      ...DEFAULTS,
      type: 'one-off',
    })
  })

  it('keeps an explicit page', () => {
    expect(patchEventsView(DEFAULTS, { page: 2 })).toEqual({ ...DEFAULTS, page: 2 })
  })
})

describe('columnAriaSort', () => {
  it('names the direction on the sorted column only', () => {
    expect(columnAriaSort(DEFAULTS, 'when')).toBe('ascending')
    expect(columnAriaSort({ ...DEFAULTS, sort: 'title', dir: 'desc' }, 'title')).toBe('descending')
    expect(columnAriaSort(DEFAULTS, 'title')).toBeUndefined()
  })
})

describe('hasActiveFilters', () => {
  it('is true when a search or a filter narrows the list', () => {
    expect(hasActiveFilters(DEFAULTS)).toBe(false)
    expect(hasActiveFilters({ ...DEFAULTS, sort: 'title', page: 2 })).toBe(false)
    expect(hasActiveFilters({ ...DEFAULTS, q: 'x' })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULTS, type: 'one-off' })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULTS, tracking: 'untracked' })).toBe(true)
  })
})

describe('pageCountFor', () => {
  it('is at least one page, rounding a partial page up', () => {
    expect(pageCountFor(0)).toBe(1)
    expect(pageCountFor(1)).toBe(1)
    expect(pageCountFor(20)).toBe(1)
    expect(pageCountFor(21)).toBe(2)
  })
})
