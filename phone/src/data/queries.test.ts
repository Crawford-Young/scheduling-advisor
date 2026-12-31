import { createQueryClient, mayMissEarlier, type HeldWeek, type LoadedSchedule } from './queries'

const ASKED = Date.parse('2027-01-10T12:00:00.000Z')
const MINUTE = 60_000

function held(weekStart: string, loadedAtMs: number, over: Partial<LoadedSchedule> = {}): HeldWeek {
  const data = {
    timeZone: 'Etc/UTC',
    from: weekStart,
    to: weekStart,
    events: [],
    truncated: false,
    incomplete: false,
    askedAtMs: loadedAtMs,
    ...over,
  }
  return { data, dataUpdatedAt: loadedAtMs }
}

const cut = held('2027-01-10', ASKED, { incomplete: true })

describe('mayMissEarlier', () => {
  it('is false for whole weeks, and true when the first one lacks the days before it', () => {
    expect(mayMissEarlier([held('2027-01-10', ASKED)])).toBe(false)
    expect(mayMissEarlier([cut])).toBe(true)
    expect(mayMissEarlier([cut, held('2027-01-17', ASKED)])).toBe(true)
  })

  it('takes the days the second one lacks from the first one', () => {
    expect(mayMissEarlier([held('2027-01-03', ASKED), cut])).toBe(false)
    // The week after is often loaded ahead, right after the one on show.
    expect(mayMissEarlier([held('2027-01-03', ASKED - MINUTE / 2), cut])).toBe(false)
  })

  it.each([
    ['is not there', { data: undefined, dataUpdatedAt: 0 }],
    ['is old', held('2027-01-03', ASKED - 10 * MINUTE)],
    ['was cut short', held('2027-01-03', ASKED, { truncated: true })],
  ])('does not when the first one %s', (_, first) => {
    expect(mayMissEarlier([first, cut])).toBe(true)
  })
})

describe('createQueryClient', () => {
  afterEach(() => jest.useRealTimers())

  // A row of a request must still be busy, or say what failed, on coming back to the screen.
  it('holds what was sent to a request for good, though no screen reads it', () => {
    jest.useFakeTimers()
    const client = createQueryClient()
    client.setQueryData(['friend-sends', 'live'], {})
    jest.advanceTimersByTime(24 * 60 * MINUTE)
    expect(client.getQueryData(['friend-sends', 'live'])).toEqual({})
    client.clear()
  })
})
