import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DueReminder } from '@/lib/session-reminders'
import { REMINDER_DISMISSALS_KEY } from '@/lib/reminder-dismissals'
import { isSignedOutActionError, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

const noticeSignedOut = vi.hoisted(() => vi.fn<(error: unknown) => boolean>())
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut }))

let pathname = '/calendar'
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  usePathname: () => pathname,
}))

import { SessionReminders } from './session-reminders'

const SOON = new Date(Date.now() + 5 * 60_000)
// Past the window in which a focus or visibility refetch is skipped.
const PAST_DEDUPE_MS = 1_001
const LATER = new Date(Date.now() + 65 * 60_000)

/** The parts of a `Response` the card may read. */
interface FakeResponse {
  readonly ok: boolean
  readonly status: number
  readonly json: () => Promise<unknown>
}

function answer(body: unknown, status = 200): FakeResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

/** What the server holds as due: each read of the route asks it once. */
const dueRead = vi.fn<() => Promise<readonly DueReminder[]>>()
const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<FakeResponse>>()

function reminder(overrides: Partial<DueReminder> = {}): DueReminder {
  return {
    id: 'event-1',
    title: 'Strength',
    startAt: SOON.toISOString(),
    endAt: LATER.toISOString(),
    ...overrides,
  }
}

function region(): HTMLElement {
  return screen.getByRole('region', { name: 'Session reminders' })
}

/** Moves the clock past the dedupe window; the caller restores the spy. */
function pastDedupeWindow(): { mockRestore: () => void } {
  const later = Date.now() + PAST_DEDUPE_MS
  return vi.spyOn(Date, 'now').mockReturnValue(later)
}

function addMain(): HTMLElement {
  const main = document.createElement('main')
  document.body.appendChild(main)
  return main
}

function openLink(title = 'Strength'): HTMLElement {
  return screen.getByRole('link', { name: `Open session: ${title}` })
}

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  pathname = '/calendar'
  dueRead.mockReset().mockResolvedValue([reminder()])
  fetchMock.mockReset().mockImplementation(async () => answer(await dueRead()))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('SessionReminders', () => {
  it('keeps a polite live region mounted, with no empty landmark, when nothing is due', async () => {
    dueRead.mockResolvedValue([])
    const { container } = render(<SessionReminders />)
    await waitFor(() => expect(dueRead).toHaveBeenCalledTimes(1))
    expect(container.firstElementChild).toHaveAttribute('aria-live', 'polite')
    expect(screen.queryByRole('region')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('puts the labelled region inside the live region once a reminder shows', async () => {
    const { container } = render(<SessionReminders />)
    await screen.findByText('Strength')
    expect(container.firstElementChild).toContainElement(region())
  })

  it('shows one card at a time, the earliest, with how many more wait', async () => {
    dueRead.mockResolvedValue([
      reminder(),
      reminder({ id: 'event-2', title: 'Mobility' }),
      reminder({ id: 'event-3', title: 'Run' }),
    ])
    render(<SessionReminders />)
    expect(await screen.findByText('Strength')).toBeInTheDocument()
    expect(screen.queryByText('Mobility')).toBeNull()
    expect(screen.getByText('· +2 more')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^Dismiss reminder/ })).toHaveLength(1)
  })

  it('moves on to the next card on dismiss, focusing its dismiss button', async () => {
    dueRead.mockResolvedValue([reminder(), reminder({ id: 'event-2', title: 'Mobility' })])
    render(<SessionReminders />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss reminder: Strength' }))
    const next = screen.getByRole('button', { name: 'Dismiss reminder: Mobility' })
    expect(next).toHaveFocus()
    expect(screen.queryByText(/more$/)).toBeNull()
  })

  it('moves focus to main once the last card is dismissed, never to body', async () => {
    const main = document.createElement('main')
    document.body.appendChild(main)
    try {
      render(<SessionReminders />)
      await userEvent.click(
        await screen.findByRole('button', { name: 'Dismiss reminder: Strength' }),
      )
      expect(main).toHaveFocus()
      expect(main).toHaveAttribute('tabindex', '-1')
    } finally {
      main.remove()
    }
  })

  it('keeps an existing tabindex on main, and does nothing without a main', async () => {
    const { unmount } = render(<SessionReminders />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss reminder: Strength' }))
    expect(document.activeElement?.tagName).not.toBe('MAIN')
    unmount()
    const main = document.createElement('main')
    main.tabIndex = 0
    document.body.appendChild(main)
    try {
      dueRead.mockResolvedValue([reminder({ id: 'event-9', title: 'Swim' })])
      render(<SessionReminders />)
      await userEvent.click(await screen.findByRole('button', { name: 'Dismiss reminder: Swim' }))
      expect(main).toHaveFocus()
      expect(main).toHaveAttribute('tabindex', '0')
    } finally {
      main.remove()
    }
  })

  it('fetches again when the page becomes visible, not when it is hidden', async () => {
    render(<SessionReminders />)
    await screen.findByText('Strength')
    const state = vi.spyOn(document, 'visibilityState', 'get')
    const clock = pastDedupeWindow()
    try {
      state.mockReturnValue('hidden')
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(dueRead).toHaveBeenCalledTimes(1)
      state.mockReturnValue('visible')
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitFor(() => expect(dueRead).toHaveBeenCalledTimes(2))
    } finally {
      state.mockRestore()
      clock.mockRestore()
    }
  })

  it('shows a due reminder linking to its session', async () => {
    render(<SessionReminders />)
    expect(await screen.findByText('Strength')).toBeInTheDocument()
    expect(openLink()).toHaveAttribute('href', '/sessions/event-1')
    expect(screen.getByText(/^Starts at /)).toBeInTheDocument()
  })

  it('says Started once the event has begun', async () => {
    dueRead.mockResolvedValue([reminder({ startAt: new Date(Date.now() - 60_000).toISOString() })])
    render(<SessionReminders />)
    expect(await screen.findByText(/^Started at /)).toBeInTheDocument()
  })

  /** Enter on the shown card's Open link, with the test standing in for the router. */
  async function openByKeyboard(title = 'Strength'): Promise<void> {
    const link = openLink(title)
    link.addEventListener('click', (e) => e.preventDefault())
    link.focus()
    await userEvent.keyboard('{Enter}')
  }

  function blurActive(): void {
    const active = document.activeElement
    if (active instanceof HTMLElement) active.blur()
  }

  it('lands focus on main once a keyboard Open session reaches its page (one card)', async () => {
    const main = addMain()
    try {
      const { rerender } = render(<SessionReminders />)
      await screen.findByText('Strength')
      await openByKeyboard()
      expect(screen.queryByText('Strength')).toBeNull()
      expect(document.activeElement).not.toBe(document.body)
      // Whatever happened to focus on the way, the destination hands it to main.
      blurActive()
      expect(document.body).toHaveFocus()
      pathname = '/sessions/event-1'
      rerender(<SessionReminders />)
      expect(main).toHaveFocus()
    } finally {
      main.remove()
    }
  })

  it('never rests focus on the next card after a keyboard Open session (two cards)', async () => {
    dueRead.mockResolvedValue([reminder(), reminder({ id: 'event-2', title: 'Mobility' })])
    const main = addMain()
    try {
      const { rerender } = render(<SessionReminders />)
      await screen.findByText('Strength')
      await openByKeyboard()
      // Before the route change: on main, not on the next card's controls.
      expect(openLink('Mobility')).not.toHaveFocus()
      expect(screen.getByRole('button', { name: 'Dismiss reminder: Mobility' })).not.toHaveFocus()
      expect(main).toHaveFocus()
      pathname = '/sessions/event-1'
      rerender(<SessionReminders />)
      expect(main).toHaveFocus()
      expect(openLink('Mobility')).not.toHaveFocus()
    } finally {
      main.remove()
    }
  })

  it("does not reuse the opened card's link for the next card", async () => {
    dueRead.mockResolvedValue([reminder(), reminder({ id: 'event-2', title: 'Mobility' })])
    render(<SessionReminders />)
    await screen.findByText('Strength')
    const opened = openLink()
    await openByKeyboard()
    expect(openLink('Mobility')).not.toBe(opened)
    expect(openLink('Mobility')).not.toHaveFocus()
  })

  it("leaves the destination's own focus alone, and forgets an open that went elsewhere", async () => {
    const main = addMain()
    const own = document.createElement('button')
    main.appendChild(own)
    try {
      const { rerender } = render(<SessionReminders />)
      await screen.findByText('Strength')
      await openByKeyboard()
      own.focus()
      pathname = '/sessions/event-1'
      rerender(<SessionReminders />)
      expect(own).toHaveFocus()

      dueRead.mockResolvedValue([reminder({ id: 'event-2', title: 'Mobility' })])
      pathname = '/calendar'
      rerender(<SessionReminders />)
      await screen.findByText('Mobility')
      await openByKeyboard('Mobility')
      blurActive()
      pathname = '/goals'
      rerender(<SessionReminders />)
      expect(document.body).toHaveFocus()
      pathname = '/sessions/event-2'
      rerender(<SessionReminders />)
      expect(document.body).toHaveFocus()
    } finally {
      main.remove()
    }
  })

  it('keeps focus off body when the opened session is the page already showing', async () => {
    pathname = '/sessions/event-1'
    const main = addMain()
    try {
      render(<SessionReminders />)
      await screen.findByText('Strength')
      await openByKeyboard()
      expect(screen.queryByText('Strength')).toBeNull()
      expect(main).toHaveFocus()
    } finally {
      main.remove()
    }
  })

  it('moves focus to main when a route change to a data-no-fab page hides the card', async () => {
    const main = addMain()
    const chat = document.createElement('div')
    try {
      const { rerender } = render(<SessionReminders />)
      const dismiss = await screen.findByRole('button', { name: 'Dismiss reminder: Strength' })
      dismiss.focus()
      chat.setAttribute('data-no-fab', '')
      main.appendChild(chat)
      pathname = '/chat/conversation-1'
      rerender(<SessionReminders />)
      expect(main).toHaveFocus()
      expect(main).toHaveAttribute('tabindex', '-1')
    } finally {
      main.remove()
    }
  })

  it('leaves focus alone on a data-no-fab route when it is outside the card', async () => {
    const main = addMain()
    const outside = document.createElement('button')
    main.appendChild(outside)
    main.setAttribute('data-no-fab', '')
    try {
      const { rerender } = render(<SessionReminders />)
      await screen.findByText('Strength')
      outside.focus()
      pathname = '/chat'
      rerender(<SessionReminders />)
      expect(outside).toHaveFocus()
    } finally {
      main.remove()
    }
  })

  it('flips Starts at to Started at when the start time arrives, with no re-fetch', async () => {
    vi.useFakeTimers()
    const lead = 2 * 60_000
    dueRead.mockResolvedValue([reminder({ startAt: new Date(Date.now() + lead).toISOString() })])
    render(<SessionReminders />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByText(/^Starts at /)).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(lead - 1)
    })
    expect(screen.getByText(/^Starts at /)).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(screen.getByText(/^Started at /)).toBeInTheDocument()
    expect(dueRead).toHaveBeenCalledTimes(1)
  })

  it('keeps Started at once the timer has fired, even if the clock reads a moment early', async () => {
    vi.useFakeTimers()
    const lead = 2 * 60_000
    const start = Date.now() + lead
    dueRead.mockResolvedValue([reminder({ startAt: new Date(start).toISOString() })])
    const { rerender } = render(<SessionReminders />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(lead)
    })
    expect(screen.getByText(/^Started at /)).toBeInTheDocument()
    // The clock alone would now say "Starts at"; the timer's word holds.
    const early = vi.spyOn(Date, 'now').mockReturnValue(start - 1)
    try {
      rerender(<SessionReminders />)
      expect(screen.getByText(/^Started at /)).toBeInTheDocument()
      expect(dueRead).toHaveBeenCalledTimes(1)
    } finally {
      early.mockRestore()
    }
  })

  it('clears the start timer when the card changes, and times the next card on its own', async () => {
    vi.useFakeTimers()
    const first = 2 * 60_000
    const second = 10 * 60_000
    dueRead.mockResolvedValue([
      reminder({ startAt: new Date(Date.now() + first).toISOString() }),
      reminder({
        id: 'event-2',
        title: 'Mobility',
        startAt: new Date(Date.now() + second).toISOString(),
      }),
    ])
    render(<SessionReminders />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(vi.getTimerCount()).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss reminder: Strength' }))
    expect(screen.getByText('Mobility')).toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(first)
    })
    expect(screen.getByText(/^Starts at /)).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(second - first)
    })
    expect(screen.getByText(/^Started at /)).toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the start timer on unmount, and sets none for a started event', async () => {
    vi.useFakeTimers()
    const { unmount } = render(<SessionReminders />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    dueRead.mockResolvedValue([reminder({ startAt: new Date(Date.now() - 60_000).toISOString() })])
    render(<SessionReminders />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByText(/^Started at /)).toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('hides a dismissed reminder and remembers it on this device', async () => {
    const { unmount } = render(<SessionReminders />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss reminder: Strength' }))
    expect(screen.queryByText('Strength')).toBeNull()
    expect(window.localStorage.getItem(REMINDER_DISMISSALS_KEY)).toContain('event-1@')
    unmount()
    render(<SessionReminders />)
    await waitFor(() => expect(dueRead).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Strength')).toBeNull()
  })

  it('hides a reminder once it is opened', async () => {
    render(<SessionReminders />)
    const link = await screen.findByRole('link', { name: 'Open session: Strength' })
    link.addEventListener('click', (e) => e.preventDefault())
    await userEvent.click(link)
    expect(screen.queryByText('Strength')).toBeNull()
    expect(window.localStorage.getItem(REMINDER_DISMISSALS_KEY)).toContain('event-1@')
  })

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd', { metaKey: true }],
    ['Shift', { shiftKey: true }],
    ['Alt', { altKey: true }],
    ['middle (click event)', { button: 1 }],
  ])('keeps the card and focus on a %s-click that opens a new tab', async (_name, init) => {
    render(<SessionReminders />)
    const link = await screen.findByRole('link', { name: 'Open session: Strength' })
    link.addEventListener('click', (e) => e.preventDefault())
    link.focus()
    fireEvent.click(link, init)
    expect(screen.getByText('Strength')).toBeInTheDocument()
    expect(link).toHaveFocus()
    expect(window.localStorage.getItem(REMINDER_DISMISSALS_KEY)).toBeNull()
  })

  // A guard on React and browser behaviour: onClick never fires on auxclick.
  it('keeps the card and focus on a middle-click (auxclick)', async () => {
    render(<SessionReminders />)
    const link = await screen.findByRole('link', { name: 'Open session: Strength' })
    link.focus()
    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    expect(screen.getByText('Strength')).toBeInTheDocument()
    expect(link).toHaveFocus()
    expect(window.localStorage.getItem(REMINDER_DISMISSALS_KEY)).toBeNull()
  })

  it('shows a dismissed reminder again once its event moves', async () => {
    const { rerender } = render(<SessionReminders />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss reminder: Strength' }))
    dueRead.mockResolvedValue([
      reminder({ startAt: new Date(SOON.getTime() + 60_000).toISOString() }),
    ])
    pathname = '/events'
    rerender(<SessionReminders />)
    expect(await screen.findByText('Strength')).toBeInTheDocument()
  })

  it('fetches again on navigation', async () => {
    const { rerender } = render(<SessionReminders />)
    await screen.findByText('Strength')
    dueRead.mockResolvedValue([reminder({ id: 'event-2', title: 'Mobility' })])
    pathname = '/events'
    rerender(<SessionReminders />)
    expect(await screen.findByText('Mobility')).toBeInTheDocument()
    expect(screen.queryByText('Strength')).toBeNull()
    expect(dueRead).toHaveBeenCalledTimes(2)
  })

  it('fetches again on window focus and drops a reminder no longer due', async () => {
    render(<SessionReminders />)
    await screen.findByText('Strength')
    dueRead.mockResolvedValue([])
    const clock = pastDedupeWindow()
    try {
      act(() => {
        fireEvent.focus(window)
      })
      await waitFor(() => expect(screen.queryByText('Strength')).toBeNull())
      expect(dueRead).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('fetches once when focus and visibility fire together', async () => {
    render(<SessionReminders />)
    await screen.findByText('Strength')
    const clock = pastDedupeWindow()
    try {
      act(() => {
        fireEvent.focus(window)
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitFor(() => expect(dueRead).toHaveBeenCalledTimes(2))
      await act(async () => {
        await Promise.resolve()
      })
      expect(dueRead).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('skips a focus fetch just after another, but always fetches on navigation', async () => {
    const { rerender } = render(<SessionReminders />)
    await screen.findByText('Strength')
    act(() => {
      fireEvent.focus(window)
    })
    expect(dueRead).toHaveBeenCalledTimes(1)
    pathname = '/events'
    rerender(<SessionReminders />)
    await waitFor(() => expect(dueRead).toHaveBeenCalledTimes(2))
  })

  it.each([
    ['removes', []],
    ['replaces', [reminder({ id: 'event-2', title: 'Mobility' })]],
  ])('hands focus to main when a refetch %s the focused card', async (_, next) => {
    const main = addMain()
    try {
      const { rerender } = render(<SessionReminders />)
      const dismiss = await screen.findByRole('button', { name: 'Dismiss reminder: Strength' })
      dismiss.focus()
      dueRead.mockResolvedValue(next)
      pathname = '/events'
      rerender(<SessionReminders />)
      await waitFor(() => expect(main).toHaveFocus())
    } finally {
      main.remove()
    }
  })

  it('leaves focus alone when a refetch keeps the card, or focus is elsewhere', async () => {
    const main = addMain()
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    try {
      const { rerender } = render(<SessionReminders />)
      const dismiss = await screen.findByRole('button', { name: 'Dismiss reminder: Strength' })
      dismiss.focus()
      pathname = '/events'
      rerender(<SessionReminders />)
      await waitFor(() => expect(dueRead).toHaveBeenCalledTimes(2))
      await act(async () => {
        await Promise.resolve()
      })
      expect(dismiss).toHaveFocus()
      outside.focus()
      dueRead.mockResolvedValue([])
      pathname = '/goals'
      rerender(<SessionReminders />)
      await waitFor(() => expect(screen.queryByText('Strength')).toBeNull())
      expect(outside).toHaveFocus()
    } finally {
      main.remove()
      outside.remove()
    }
  })

  it('stops listening for focus once unmounted', async () => {
    const { unmount } = render(<SessionReminders />)
    await waitFor(() => expect(dueRead).toHaveBeenCalledTimes(1))
    unmount()
    fireEvent.focus(window)
    expect(dueRead).toHaveBeenCalledTimes(1)
  })

  it('fails soft: a failed fetch shows nothing', async () => {
    const { rerender } = render(<SessionReminders />)
    await screen.findByText('Strength')
    dueRead.mockRejectedValue(new Error('offline'))
    pathname = '/events'
    rerender(<SessionReminders />)
    await waitFor(() => expect(screen.queryByText('Strength')).toBeNull())
  })

  // #485: the proxy answers a signed-out API request 401.
  // A read still out when the person signs out is refused, but they asked for that.
  it('says nothing about a 401 that lands after the card is gone', async () => {
    let land: (response: FakeResponse) => void = () => {}
    fetchMock.mockReturnValue(new Promise((resolve) => (land = resolve)))
    const { unmount } = render(<SessionReminders />)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    unmount()
    await act(async () => land(answer({ error: 'Unauthorized' }, 401)))
    expect(noticeSignedOut).not.toHaveBeenCalled()
  })

  it('shows nothing and hands a 401 to the signed-out notice', async () => {
    const { rerender } = render(<SessionReminders />)
    await screen.findByText('Strength')
    fetchMock.mockResolvedValue(answer({ error: 'Unauthorized' }, 401))
    pathname = '/events'
    rerender(<SessionReminders />)
    await waitFor(() => expect(screen.queryByText('Strength')).toBeNull())
    expect(noticeSignedOut).toHaveBeenCalledTimes(1)
    const [error] = noticeSignedOut.mock.calls[0] ?? []
    expect(isSignedOutActionError(error)).toBe(true)
    expect((error as Error).message).toBe(SIGNED_OUT_ACTION_MESSAGE)
  })

  it('reads the due route, never from a cache', async () => {
    render(<SessionReminders />)
    await screen.findByText('Strength')
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/api/reminders/due',
      expect.objectContaining({ cache: 'no-store' }),
    )
  })

  // Each bad answer follows a good one, so "shows nothing" is seen as the card going.
  it.each<[string, FakeResponse]>([
    ['a 403', answer([reminder()], 403)],
    ['a 429', answer([reminder()], 429)],
    ['a 500', answer([reminder()], 500)],
    [
      'a body that is not JSON',
      { ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token <')) },
    ],
    ['a null body', answer(null)],
    ['a body that is not a list', answer({ reminders: [reminder()] })],
    ['a list holding a non-object', answer([reminder(), 'event-2'])],
    ['an item with a field missing', answer([{ id: 'event-1', title: 'Strength' }])],
    ['an item with a field of the wrong type', answer([{ ...reminder(), title: 7 }])],
  ])('shows nothing, with no sign-in notice, for %s', async (_name, response) => {
    const { rerender } = render(<SessionReminders />)
    await screen.findByText('Strength')
    fetchMock.mockResolvedValue(response)
    pathname = '/events'
    rerender(<SessionReminders />)
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull())
    expect(noticeSignedOut.mock.calls.filter(([error]) => isSignedOutActionError(error))).toEqual(
      [],
    )
  })

  it('ignores an older answer whose body arrives after a newer one', async () => {
    let finishBody: (value: unknown) => void = () => undefined
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        new Promise((resolve) => {
          finishBody = resolve
        }),
    })
    dueRead.mockResolvedValue([reminder({ id: 'event-2', title: 'Mobility' })])
    const { rerender } = render(<SessionReminders />)
    pathname = '/events'
    rerender(<SessionReminders />)
    expect(await screen.findByText('Mobility')).toBeInTheDocument()
    await act(async () => {
      finishBody([reminder()])
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.queryByText('Strength')).toBeNull()
    expect(screen.getByText('Mobility')).toBeInTheDocument()
  })

  it('ignores a fetch that answers after a newer one', async () => {
    let answerFirst: (value: readonly DueReminder[]) => void = () => undefined
    dueRead.mockReturnValueOnce(
      new Promise((resolve) => {
        answerFirst = resolve
      }),
    )
    dueRead.mockResolvedValueOnce([reminder({ id: 'event-2', title: 'Mobility' })])
    const { rerender } = render(<SessionReminders />)
    pathname = '/events'
    rerender(<SessionReminders />)
    expect(await screen.findByText('Mobility')).toBeInTheDocument()
    await act(async () => {
      answerFirst([reminder()])
      // A macrotask, so the late answer's body has been read too.
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.queryByText('Strength')).toBeNull()
  })

  it.each(['dark', 'light'])(
    'has no axe violations with a reminder showing (%s theme)',
    async (theme) => {
      document.documentElement.className = theme
      const { container } = render(<SessionReminders />)
      await screen.findByText('Strength')
      expect(await axe(container)).toHaveNoViolations()
    },
  )

  it('docks at the bottom, above the tab bar on phones and the fab from md', async () => {
    const { container } = render(<SessionReminders />)
    await screen.findByText('Strength')
    const dock = (container.firstElementChild as HTMLElement).className
    expect(dock).not.toMatch(/(^|\s)top-/)
    expect(dock).toMatch(/max-md:bottom-\S*--tab-bar-clearance/)
    expect(dock).toMatch(/md:bottom-\S*--fab-clearance/)
  })

  it('hides on a route marked data-no-fab (chat), and keeps fetching there', async () => {
    const { container, rerender } = render(<SessionReminders />)
    await screen.findByText('Strength')
    const dock = (container.firstElementChild as HTMLElement).className
    expect(dock).toContain('[:root:has([data-no-fab])_&]:hidden')
    pathname = '/chat/conversation-1'
    rerender(<SessionReminders />)
    await waitFor(() => expect(dueRead).toHaveBeenCalledTimes(2))
  })

  it('gives the dismiss control a 44px target', async () => {
    render(<SessionReminders />)
    const dismiss = await screen.findByRole('button', { name: 'Dismiss reminder: Strength' })
    expect(dismiss.className).toMatch(/\bsize-11\b/)
    expect(region()).toContainElement(dismiss)
  })
})
