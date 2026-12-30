import { act, renderHook } from '@testing-library/react-native'
import { AppState, type AppStateStatus } from 'react-native'

import { phoneUses24h, useClock } from './clock'

const START = '2027-01-05T18:00:40.000Z'
const startMs = Date.parse(START)

// Here, before the fake timers put their own Intl in place of this one.
const zoneOf = jest.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')

function phone(options: Partial<Intl.ResolvedDateTimeFormatOptions>): void {
  zoneOf.mockReturnValue(options as Intl.ResolvedDateTimeFormatOptions)
}

let tellApp: (state: AppStateStatus) => void
const remove = jest.fn()

beforeEach(() => {
  jest.useFakeTimers({ now: startMs })
  phone({ timeZone: 'America/Chicago' })
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    tellApp = listener
    return { remove }
  })
})

afterEach(() => jest.useRealTimers())

describe('useClock', () => {
  it('reads the time and the zone at once, then at the turn of each minute', async () => {
    const { result } = await renderHook(useClock)
    expect(result.current).toEqual({ nowMs: startMs, timeZone: 'America/Chicago' })

    await act(() => jest.advanceTimersByTime(19_000))
    expect(result.current.nowMs).toBe(startMs)

    await act(() => jest.advanceTimersByTime(1_000))
    expect(result.current.nowMs).toBe(Date.parse('2027-01-05T18:01:00.000Z'))

    phone({ timeZone: 'Europe/Paris' })
    await act(() => jest.advanceTimersByTime(60_000))
    expect(result.current).toEqual({
      nowMs: Date.parse('2027-01-05T18:02:00.000Z'),
      timeZone: 'Europe/Paris',
    })
  })

  it('reads again when the app comes back, and not when it goes away', async () => {
    const { result } = await renderHook(useClock)
    const back = Date.parse('2027-01-06T07:30:10.000Z')
    jest.setSystemTime(back)

    await act(() => tellApp('background'))
    expect(result.current.nowMs).toBe(startMs)

    await act(() => tellApp('active'))
    expect(result.current.nowMs).toBe(back)

    // The minutes are counted from the time it came back.
    await act(() => jest.advanceTimersByTime(50_000))
    expect(result.current.nowMs).toBe(Date.parse('2027-01-06T07:31:00.000Z'))
  })

  it('stops with the screen', async () => {
    const { unmount } = await renderHook(useClock)
    await unmount()
    expect(remove).toHaveBeenCalled()
    zoneOf.mockClear()
    jest.advanceTimersByTime(120_000)
    expect(zoneOf).not.toHaveBeenCalled()
  })
})

it.each([
  ['h23', true],
  ['h24', true],
  ['h12', false],
  ['h11', false],
  [undefined, false],
] as const)('reads the hour cycle %s of the phone as 24 hours: %s', (hourCycle, expected) => {
  phone({ hourCycle })
  expect(phoneUses24h()).toBe(expected)
})
