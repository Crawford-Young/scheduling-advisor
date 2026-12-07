import { act, fireEvent, render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_IN_PROMPT_DISMISSED_PREFIX, type CheckInPromptEvent } from '@/lib/check-in-prompt'
import { CheckInPrompt } from './check-in-prompt'

vi.mock('@/components/layout/nav-progress', () => ({ LinkPendingReporter: () => null }))

const ZONE = 'America/New_York'
const DISMISSED_TODAY = `${CHECK_IN_PROMPT_DISMISSED_PREFIX}2026-12-07`
const MINUTE_MS = 60_000

// Monday, December 7, 2026 in New York (EST, UTC-5): a walk 09:00–10:00 and
// reading 13:00–14:00 local.
const EVENTS: readonly CheckInPromptEvent[] = [
  { start: '2026-12-07T14:00:00.000Z', end: '2026-12-07T15:00:00.000Z' },
  { start: '2026-12-07T18:00:00.000Z', end: '2026-12-07T19:00:00.000Z' },
]
const LUNCHTIME = '2026-12-07T18:30:00.000Z' // 13:30 local, reading still on
const EVENING = '2026-12-08T00:00:00.000Z' // 19:00 local

function renderPrompt(checkedIn = false): ReturnType<typeof render> {
  return render(<CheckInPrompt timeZone={ZONE} events={EVENTS} checkedIn={checkedIn} />)
}

function card(): HTMLElement | null {
  return screen.queryByRole('region', { name: 'Check in on today' })
}

function dismissButton(): HTMLElement {
  return screen.getByRole('button', { name: 'Dismiss the check-in reminder for today' })
}

describe('CheckInPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date(EVENING))
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('renders nothing on the server, so hydration never depends on the clock', () => {
    const html = renderToString(<CheckInPrompt timeZone={ZONE} events={EVENTS} checkedIn={false} />)
    expect(html).toBe('')
  })

  it('shows in the evening, linking to the check-in on /reflections', () => {
    renderPrompt()
    expect(card()).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Check in on today' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Check in' })).toHaveAttribute(
      'href',
      '/reflections#day-check-in',
    )
  })

  it('stays hidden while the day is still running', () => {
    vi.setSystemTime(new Date(LUNCHTIME))
    renderPrompt()
    expect(card()).toBeNull()
  })

  it('appears once the last event ends, without a reload', () => {
    vi.setSystemTime(new Date(LUNCHTIME))
    renderPrompt()
    // 13:30 → 14:00 local, when the reading block ends.
    act(() => {
      vi.advanceTimersByTime(30 * MINUTE_MS)
    })
    expect(card()).toBeInTheDocument()
  })

  it('stays hidden once today’s check-in is saved', () => {
    renderPrompt(true)
    expect(card()).toBeNull()
  })

  it('hides for the rest of the day once dismissed, and remembers it', () => {
    const { unmount } = renderPrompt()
    fireEvent.click(dismissButton())
    expect(card()).toBeNull()
    expect(window.localStorage.getItem(DISMISSED_TODAY)).not.toBeNull()
    unmount()
    renderPrompt()
    expect(card()).toBeNull()
  })

  it('moves focus on to the first control after the card when dismissed', () => {
    render(
      <>
        <CheckInPrompt timeZone={ZONE} events={EVENTS} checkedIn={false} />
        <div>
          <p>Week of December 7</p>
          <button type="button" disabled>
            Previous
          </button>
          <button type="button">Today</button>
        </div>
      </>,
    )
    fireEvent.click(dismissButton())
    expect(card()).toBeNull()
    expect(screen.getByRole('button', { name: 'Today' })).toHaveFocus()
  })

  it('leaves focus where it was when nothing after the card can take it', () => {
    render(
      <>
        <CheckInPrompt timeZone={ZONE} events={EVENTS} checkedIn={false} />
        <p>Nothing to focus</p>
      </>,
    )
    const button = dismissButton()
    button.focus()
    fireEvent.click(button)
    expect(card()).toBeNull()
    expect(document.body).toHaveFocus()
  })

  it('shows again the next evening after a dismissal', () => {
    window.localStorage.setItem(`${CHECK_IN_PROMPT_DISMISSED_PREFIX}2026-12-06`, '1')
    renderPrompt()
    expect(card()).toBeInTheDocument()
  })

  it('drops older days’ dismissals when it stores today’s', () => {
    const yesterday = `${CHECK_IN_PROMPT_DISMISSED_PREFIX}2026-12-06`
    window.localStorage.setItem(yesterday, '1')
    window.localStorage.setItem('cybond:calendar-view', 'week')
    renderPrompt()
    fireEvent.click(dismissButton())
    expect(window.localStorage.getItem(yesterday)).toBeNull()
    expect(window.localStorage.getItem(DISMISSED_TODAY)).not.toBeNull()
    expect(window.localStorage.getItem('cybond:calendar-view')).toBe('week')
  })

  it('still shows, and still dismisses, when storage is blocked', () => {
    // Blocked storage (Safari private, a denied permission) throws on access to
    // `localStorage` itself.
    const access = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    renderPrompt()
    expect(card()).toBeInTheDocument()
    fireEvent.click(dismissButton())
    expect(card()).toBeNull()
    expect(access).toHaveBeenCalled()
  })

  it('dismisses for this page when storage refuses the write', () => {
    const setItem = vi.fn(() => {
      throw new Error('QuotaExceededError')
    })
    const readOnly = {
      length: 0,
      key: () => null,
      getItem: () => null,
      setItem,
      removeItem: vi.fn(),
    } as unknown as Storage
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue(readOnly)
    renderPrompt()
    fireEvent.click(dismissButton())
    expect(setItem).toHaveBeenCalledWith(DISMISSED_TODAY, expect.any(String))
    expect(card()).toBeNull()
    // A minute later the in-memory dismissal still holds.
    act(() => {
      vi.advanceTimersByTime(MINUTE_MS)
    })
    expect(card()).toBeNull()
  })

  it('gives the link and the dismiss button 44px targets', () => {
    renderPrompt()
    expect(screen.getByRole('link', { name: 'Check in' })).toHaveClass('min-h-11')
    expect(dismissButton()).toHaveClass('size-11')
  })

  it('stops its clock when it unmounts', () => {
    const clear = vi.spyOn(globalThis, 'clearInterval')
    const { unmount } = renderPrompt()
    unmount()
    expect(clear).toHaveBeenCalled()
  })

  it('has no axe violations', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(EVENING))
    const { container } = render(
      <main>
        <CheckInPrompt timeZone={ZONE} events={EVENTS} checkedIn={false} />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
