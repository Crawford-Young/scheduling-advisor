import { StrictMode } from 'react'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestEventFocus } from './event-focus-request'
import { FocusSearchedEvent } from './focus-searched-event'

const FIND_MS = 100
const GIVE_UP_MS = 2_000
const STALE_MS = 60_000
const START = new Date(2027, 0, 8, 14)
const DATE = '2027-01-08'

function Page({ chip = true }: { readonly chip?: boolean }): React.JSX.Element {
  return (
    <>
      <button type="button" aria-label="Choose date, Jan 7 – 13, 2027">
        Jan
      </button>
      <input aria-label="elsewhere" />
      {chip && (
        <div data-testid="week-calendar">
          <button type="button" aria-pressed="false">
            Fri 8
          </button>
          <div data-chip-layer="">
            <button type="button">
              <span>Dentist</span>
              <span>, 2:00–3:00 PM</span>
            </button>
          </div>
        </div>
      )}
      <FocusSearchedEvent use24h={false} />
    </>
  )
}

const chipButton = (): HTMLElement => screen.getByRole('button', { name: /^Dentist/ })
const title = (): HTMLElement => screen.getByRole('button', { name: /^Choose date/ })

const ask = (): void => act(() => requestEventFocus({ title: 'Dentist', start: START, date: DATE }))
const wait = (ms: number): void => act(() => void vi.advanceTimersByTime(ms))

beforeEach(() => {
  vi.useFakeTimers()
  window.history.replaceState(null, '', `/calendar?date=${DATE}`)
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  // Drop anything a case left pending.
  render(<FocusSearchedEvent use24h={false} />).unmount()
  wait(STALE_MS)
  vi.useRealTimers()
})

describe('FocusSearchedEvent', () => {
  it('focuses and scrolls to an event asked for before the calendar opened', () => {
    ask()
    render(<Page />, { wrapper: StrictMode })
    wait(FIND_MS)
    expect(chipButton()).toHaveFocus()
    expect(chipButton().scrollIntoView).toHaveBeenCalled()
  })

  it('answers a request made while the calendar is open, each time', () => {
    render(<Page />)
    ask()
    wait(FIND_MS)
    expect(chipButton()).toHaveFocus()
    chipButton().blur()
    ask()
    wait(FIND_MS)
    expect(chipButton()).toHaveFocus()
  })

  it('waits for the calendar to draw', () => {
    const view = render(<Page chip={false} />)
    ask()
    wait(FIND_MS)
    expect(document.body).toHaveFocus()
    view.rerender(<Page />)
    wait(FIND_MS)
    expect(chipButton()).toHaveFocus()
  })

  it('does not look before the calendar has moved to that date', () => {
    window.history.replaceState(null, '', '/calendar?date=2026-12-30')
    render(<Page />)
    ask()
    wait(GIVE_UP_MS)
    expect(document.body).toHaveFocus()
    window.history.replaceState(null, '', `/calendar?date=${DATE}`)
    wait(FIND_MS)
    expect(chipButton()).toHaveFocus()
  })

  it('does not take another view of the same date for the one search opens', () => {
    window.history.replaceState(null, '', `/calendar?view=week&date=${DATE}`)
    render(<Page />)
    ask()
    wait(FIND_MS)
    expect(document.body).toHaveFocus()
    window.history.replaceState(null, '', `/calendar?date=${DATE}`)
    wait(FIND_MS)
    expect(chipButton()).toHaveFocus()
  })

  it('still waits for the calendar to draw after a slow navigation', () => {
    window.history.replaceState(null, '', '/calendar?date=2026-12-30')
    const view = render(<Page chip={false} />)
    ask()
    wait(GIVE_UP_MS * 2)
    window.history.replaceState(null, '', `/calendar?date=${DATE}`)
    wait(FIND_MS)
    expect(document.body).toHaveFocus()
    view.rerender(<Page />)
    wait(FIND_MS)
    expect(chipButton()).toHaveFocus()
  })

  it('does nothing when the calendar never gets to that date', () => {
    window.history.replaceState(null, '', '/calendar?date=2026-12-30')
    render(<Page />)
    ask()
    wait(STALE_MS)
    expect(document.body).toHaveFocus()
  })

  it('falls back to the date title when the event never appears', () => {
    render(<Page chip={false} />)
    ask()
    wait(GIVE_UP_MS)
    expect(title()).toHaveFocus()
  })

  it('leaves focus alone once the person has moved on', () => {
    render(<Page />)
    ask()
    screen.getByRole('textbox').focus()
    wait(FIND_MS)
    expect(screen.getByRole('textbox')).toHaveFocus()
  })

  it('does it once: a second visit to the calendar does nothing', () => {
    ask()
    const first = render(<Page />)
    wait(FIND_MS)
    first.unmount()
    render(<Page />)
    wait(GIVE_UP_MS)
    expect(document.body).toHaveFocus()
  })

  it('drops a request that was never taken up in time', () => {
    ask()
    wait(STALE_MS)
    render(<Page />)
    wait(GIVE_UP_MS)
    expect(document.body).toHaveFocus()
  })
})
