import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProfileWeekView } from './profile-week-view'

// Where the week is scrolled to when it opens. happy-dom lays nothing out, so the
// geometry is given here: a 640px week (a 52px hour column, then seven of 84px)
// in a view of `viewWidth`.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEEK_WIDTH = 640
const HOURS_WIDTH = 52
const DAY_WIDTH = 84
const PHONE = 358
const DESKTOP = 900
/** Wednesday 22 July 2026, in the week of Sunday the 19th. */
const TODAY = new Date(2026, 6, 22, 12)
const THIS_WEEK = '2026-07-19'
const LAST_WEEK = '2026-07-12'
/** Wednesday's middle (52 + 3.5 x 84) in the middle of the phone's view. */
const WEDNESDAY_CENTRED = 167

let viewWidth = PHONE

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }))
vi.mock('@/lib/ui', () => ({
  WeekCalendarView: () => (
    <div>
      {DAYS.map((day) => (
        <button key={day} type="button" aria-pressed={false}>
          {day}
        </button>
      ))}
    </div>
  ),
}))

function scroller(): HTMLElement {
  return screen.getByTestId('profile-week-scroller')
}

function week(weekStart: string): React.JSX.Element {
  return <ProfileWeekView events={[]} weekStart={weekStart} timeZone="UTC" />
}

/** A scroll by the person: the view has moved, then the browser says so. */
function scrollTo(left: number): void {
  scroller().scrollLeft = left
  fireEvent.scroll(scroller())
}

beforeEach(() => {
  viewWidth = PHONE
  vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const day = DAYS.indexOf(this.textContent ?? '')
    if (day === -1) return new DOMRect(0, 0, Math.min(viewWidth, WEEK_WIDTH), 500)
    return new DOMRect(HOURS_WIDTH + day * DAY_WIDTH - scroller().scrollLeft, 0, DAY_WIDTH, 40)
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ProfileWeekView on a narrow screen', () => {
  it('opens with today in the middle, moving neither the page nor the focus', () => {
    const intoView = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    const pageScroll = vi.spyOn(window, 'scrollTo')
    render(week(THIS_WEEK))

    expect(scroller().scrollLeft).toBe(WEDNESDAY_CENTRED)
    expect(intoView).not.toHaveBeenCalled()
    expect(pageScroll).not.toHaveBeenCalled()
    expect(document.body).toHaveFocus()
  })

  it('stays at the start when today already shows', () => {
    vi.setSystemTime(new Date(2026, 6, 20, 12))
    render(week(THIS_WEEK))
    expect(scroller().scrollLeft).toBe(0)
  })

  it('stays at the start when the whole week fits', () => {
    viewWidth = DESKTOP
    vi.setSystemTime(new Date(2026, 6, 25, 12))
    render(week(THIS_WEEK))
    expect(scroller().scrollLeft).toBe(0)
  })

  it.each([LAST_WEEK, '2026-07-26'])('stays at the start for %s, which has no today', (start) => {
    render(week(start))
    expect(scroller().scrollLeft).toBe(0)
  })

  it('moves to today when the week it falls in is opened later', () => {
    const { rerender } = render(week(LAST_WEEK))
    rerender(week(THIS_WEEK))
    expect(scroller().scrollLeft).toBe(WEDNESDAY_CENTRED)
  })

  it('stays where it is on a refresh of the same week', () => {
    const { rerender } = render(week(THIS_WEEK))
    fireEvent.scroll(scroller())
    scroller().scrollLeft = 0
    rerender(week(THIS_WEEK))
    expect(scroller().scrollLeft).toBe(0)
  })

  it('leaves the place to the person once they have scrolled', () => {
    const { rerender } = render(week(LAST_WEEK))
    scrollTo(20)
    rerender(week(THIS_WEEK))
    expect(scroller().scrollLeft).toBe(20)
  })

  it('does not take its own scroll for theirs', () => {
    const { rerender } = render(week(THIS_WEEK))
    fireEvent.scroll(scroller())
    rerender(week(LAST_WEEK))
    vi.setSystemTime(new Date(2026, 6, 18, 12))
    rerender(week(THIS_WEEK))
    rerender(week(LAST_WEEK))
    // Saturday's middle (52 + 6.5 x 84 = 598) less half the view.
    expect(scroller().scrollLeft).toBe(419)
  })
})
