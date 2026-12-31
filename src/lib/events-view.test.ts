import { describe, expect, it } from 'vitest'
import {
  DEFAULT_EVENTS_VIEW,
  EVENTS_GROUP_LIMIT,
  EVENTS_PATH,
  MAX_EVENTS_SEARCH_LENGTH,
  SERIES_EVENTS_FIRST,
  SERIES_EVENTS_MAX,
  SERIES_EVENTS_STEP,
  eventsViewHref,
  hasActiveFilters,
  parseEventsView,
  type EventsView,
  showsPast,
  viewHides,
} from './events-view'

const DEFAULTS: EventsView = {
  q: '',
  type: 'all',
  tracking: 'all',
  // Each group in its own date order until the person picks Name.
  sort: 'date',
  // Past opens on request only (#802): its rows are read then.
  past: false,
  // No series shows its events until one is opened (cybond-specs#57).
  open: null,
}

const SERIES_ID = '4f7a2c1e-8b3d-4e5f-9a6b-1c2d3e4f5a6b'

describe('parseEventsView', () => {
  it('is every default for an empty query', () => {
    expect(parseEventsView({})).toEqual(DEFAULTS)
    expect(DEFAULT_EVENTS_VIEW).toEqual(DEFAULTS)
  })

  it('reads every known value', () => {
    expect(
      parseEventsView({ q: 'run', type: 'one-off', tracking: 'tracked', sort: 'name', past: '1' }),
    ).toEqual({
      q: 'run',
      type: 'one-off',
      tracking: 'tracked',
      sort: 'name',
      past: true,
      open: null,
    })
    expect(parseEventsView({ type: 'repeating', tracking: 'untracked' })).toEqual({
      ...DEFAULTS,
      type: 'repeating',
      tracking: 'untracked',
    })
  })

  it('falls back to the default for any unknown value, field by field', () => {
    expect(
      parseEventsView({ type: 'habits', tracking: 'yes', sort: 'Name', past: 'true', q: 'gym' }),
    ).toEqual({
      ...DEFAULTS,
      q: 'gym',
    })
  })

  it('a repeated param is the default, never one of its values', () => {
    expect(
      parseEventsView({
        q: ['a', 'b'],
        type: ['one-off', 'repeating'],
        sort: ['name', 'name'],
        past: ['1', '1'],
      }),
    ).toEqual(DEFAULTS)
  })

  it('trims the search and caps its length', () => {
    expect(parseEventsView({ q: '  stretch  ' }).q).toBe('stretch')
    const long = 'x'.repeat(MAX_EVENTS_SEARCH_LENGTH + 20)
    expect(parseEventsView({ q: long }).q).toHaveLength(MAX_EVENTS_SEARCH_LENGTH)
  })

  it('ignores params it does not own, the retired title sort and paging ones included', () => {
    expect(parseEventsView({ all: '1', edit: 'x', sort: 'title', dir: 'desc', page: '2' })).toEqual(
      DEFAULTS,
    )
  })
})

describe('the Past choice (cybond-specs#89)', () => {
  it('reads and writes type=past, and shows Past whatever past= says', () => {
    const past = parseEventsView({ type: 'past' })
    expect(past).toEqual({ ...DEFAULTS, type: 'past' })
    expect(eventsViewHref(past)).toBe('/events?type=past')
    expect(hasActiveFilters(past)).toBe(true)
    expect(showsPast(past)).toBe(true)
  })

  it('otherwise follows past=1', () => {
    expect(showsPast(DEFAULTS)).toBe(false)
    expect(showsPast({ ...DEFAULTS, past: true })).toBe(true)
    expect(showsPast({ ...DEFAULTS, type: 'repeating' })).toBe(false)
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
    expect(eventsViewHref({ ...DEFAULTS, sort: 'name' })).toBe('/events?sort=name')
  })

  it('round-trips through the parser, encoding the search', () => {
    const view: EventsView = {
      q: 'a&b c',
      type: 'repeating',
      tracking: 'untracked',
      sort: 'name',
      past: true,
      open: { seriesId: SERIES_ID, upcoming: 25, past: 45 },
    }
    const href = eventsViewHref(view)
    expect(href).toBe(
      `/events?q=a%26b+c&type=repeating&tracking=untracked&sort=name&past=1&open=${SERIES_ID}&openUpcoming=25&openPast=45`,
    )
    const params = Object.fromEntries(new URL(href, 'https://x.test').searchParams)
    expect(parseEventsView(params)).toEqual(view)
  })
})

describe('the open series (cybond-specs#57)', () => {
  it('opens a series by its uuid, its first events in each direction', () => {
    expect(parseEventsView({ open: SERIES_ID }).open).toEqual({
      seriesId: SERIES_ID,
      upcoming: SERIES_EVENTS_FIRST,
      past: SERIES_EVENTS_FIRST,
    })
  })

  it('reads an uppercase uuid as the id the database returns', () => {
    expect(parseEventsView({ open: SERIES_ID.toUpperCase() }).open?.seriesId).toBe(SERIES_ID)
  })

  it('keeps the rest of the view, an open Past included', () => {
    expect(parseEventsView({ open: SERIES_ID, past: '1', q: 'run' })).toEqual({
      ...DEFAULTS,
      q: 'run',
      past: true,
      open: { seriesId: SERIES_ID, upcoming: SERIES_EVENTS_FIRST, past: SERIES_EVENTS_FIRST },
    })
  })

  it('ignores anything but one uuid, and the counts without a series', () => {
    expect(parseEventsView({ open: 'not-a-uuid' }).open).toBeNull()
    expect(parseEventsView({ open: `${SERIES_ID}' or 1=1` }).open).toBeNull()
    expect(parseEventsView({ open: [SERIES_ID, SERIES_ID] }).open).toBeNull()
    expect(parseEventsView({ openUpcoming: '25', openPast: '25' }).open).toBeNull()
  })

  it('reads how many events each direction shows', () => {
    expect(parseEventsView({ open: SERIES_ID, openUpcoming: '25', openPast: '45' }).open).toEqual({
      seriesId: SERIES_ID,
      upcoming: 25,
      past: 45,
    })
  })

  it('bounds each count between the first few and the named max', () => {
    const open = (count: string): unknown =>
      parseEventsView({ open: SERIES_ID, openUpcoming: count, openPast: count }).open
    const both = (count: number): unknown => ({ seriesId: SERIES_ID, upcoming: count, past: count })
    expect(open('0')).toEqual(both(SERIES_EVENTS_FIRST))
    expect(open('1')).toEqual(both(SERIES_EVENTS_FIRST))
    expect(open(String(SERIES_EVENTS_MAX + 1))).toEqual(both(SERIES_EVENTS_MAX))
    expect(open('99999999999999999999')).toEqual(both(SERIES_EVENTS_FIRST))
    expect(open('-5')).toEqual(both(SERIES_EVENTS_FIRST))
    expect(open('2.5')).toEqual(both(SERIES_EVENTS_FIRST))
    expect(open('ten')).toEqual(both(SERIES_EVENTS_FIRST))
  })

  it('names the open series, and a count only when it is not the first few', () => {
    const open = { seriesId: SERIES_ID, upcoming: SERIES_EVENTS_FIRST, past: SERIES_EVENTS_FIRST }
    expect(eventsViewHref({ ...DEFAULTS, open })).toBe(`/events?open=${SERIES_ID}`)
    expect(eventsViewHref({ ...DEFAULTS, open: { ...open, past: 25 } })).toBe(
      `/events?open=${SERIES_ID}&openPast=25`,
    )
  })

  it('is neither a filter nor a narrowing of the list', () => {
    expect(
      hasActiveFilters({
        ...DEFAULTS,
        open: { seriesId: SERIES_ID, upcoming: 5, past: 5 },
      }),
    ).toBe(false)
  })

  it('shows five at first, twenty more a press, two hundred at most', () => {
    expect(SERIES_EVENTS_FIRST).toBe(5)
    expect(SERIES_EVENTS_STEP).toBe(20)
    expect(SERIES_EVENTS_MAX).toBe(200)
  })
})

describe('hasActiveFilters', () => {
  it('is true when a search or a filter narrows the list', () => {
    expect(hasActiveFilters(DEFAULTS)).toBe(false)
    expect(hasActiveFilters({ ...DEFAULTS, past: true })).toBe(false)
    // A sort reorders the list but never narrows it.
    expect(hasActiveFilters({ ...DEFAULTS, sort: 'name' })).toBe(false)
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

describe('viewHides', () => {
  const made = { title: 'Morning Swim', repeats: false, tracked: false, over: false }
  const hides = (view: Partial<EventsView>, entry: Partial<typeof made> = {}): boolean =>
    viewHides({ ...DEFAULT_EVENTS_VIEW, ...view }, { ...made, ...entry })

  it.each<[string, Partial<EventsView>, Partial<typeof made>, boolean]>([
    ['All lists what is ahead', {}, {}, false],
    ['All keeps an ended one behind closed Past', {}, { over: true }, true],
    ['an open Past shows the ended one', { past: true }, { over: true }, false],
    ['Recurring leaves a one-off out', { type: 'repeating' }, {}, true],
    ['Recurring lists a series', { type: 'repeating' }, { repeats: true }, false],
    ['One-off lists a one-off', { type: 'one-off' }, {}, false],
    ['One-off leaves a series out', { type: 'one-off' }, { repeats: true }, true],
    ['One-off keeps an ended one behind closed Past', { type: 'one-off' }, { over: true }, true],
    ['Past leaves what is ahead out', { type: 'past' }, {}, true],
    ['Past lists an ended one', { type: 'past' }, { over: true }, false],
    ['Tracked leaves an untracked one out', { tracking: 'tracked' }, {}, true],
    ['Tracked lists a tracked one', { tracking: 'tracked' }, { tracked: true }, false],
    ['Not tracked leaves a tracked one out', { tracking: 'untracked' }, { tracked: true }, true],
    ['a search matches inside the title, in any case', { q: 'swim' }, {}, false],
    ['a search the title does not match hides it', { q: 'run' }, {}, true],
  ])('%s', (_name, view, entry, hidden) => {
    expect(hides(view, entry)).toBe(hidden)
  })
})
