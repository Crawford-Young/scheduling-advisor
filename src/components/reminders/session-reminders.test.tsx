import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DueReminder } from '@/lib/session-reminders'
import { REMINDER_DISMISSALS_KEY } from '@/lib/reminder-dismissals'

const fetchDueReminders = vi.hoisted(() => vi.fn<() => Promise<readonly DueReminder[]>>())
vi.mock('@/server/actions/reminders', () => ({ fetchDueReminders }))

let pathname = '/calendar'
vi.mock('next/navigation', () => ({ usePathname: () => pathname }))

import { SessionReminders } from './session-reminders'

const SOON = new Date(Date.now() + 5 * 60_000)
const LATER = new Date(Date.now() + 65 * 60_000)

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

function openLink(title = 'Strength'): HTMLElement {
  return screen.getByRole('link', { name: `Open session: ${title}` })
}

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  pathname = '/calendar'
  fetchDueReminders.mockResolvedValue([reminder()])
})

describe('SessionReminders', () => {
  it('keeps a polite live region mounted even with nothing due', async () => {
    fetchDueReminders.mockResolvedValue([])
    render(<SessionReminders />)
    await waitFor(() => expect(fetchDueReminders).toHaveBeenCalledTimes(1))
    expect(region()).toHaveAttribute('aria-live', 'polite')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('shows a due reminder linking to its session', async () => {
    render(<SessionReminders />)
    expect(await screen.findByText('Strength')).toBeInTheDocument()
    expect(openLink()).toHaveAttribute('href', '/sessions/event-1')
    expect(screen.getByText(/^Starts at /)).toBeInTheDocument()
  })

  it('says Started once the event has begun', async () => {
    fetchDueReminders.mockResolvedValue([
      reminder({ startAt: new Date(Date.now() - 60_000).toISOString() }),
    ])
    render(<SessionReminders />)
    expect(await screen.findByText(/^Started at /)).toBeInTheDocument()
  })

  it('hides a dismissed reminder and remembers it on this device', async () => {
    const { unmount } = render(<SessionReminders />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss reminder: Strength' }))
    expect(screen.queryByText('Strength')).toBeNull()
    expect(window.localStorage.getItem(REMINDER_DISMISSALS_KEY)).toContain('event-1@')
    unmount()
    render(<SessionReminders />)
    await waitFor(() => expect(fetchDueReminders).toHaveBeenCalledTimes(2))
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

  it('shows a dismissed reminder again once its event moves', async () => {
    const { rerender } = render(<SessionReminders />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss reminder: Strength' }))
    fetchDueReminders.mockResolvedValue([
      reminder({ startAt: new Date(SOON.getTime() + 60_000).toISOString() }),
    ])
    pathname = '/events'
    rerender(<SessionReminders />)
    expect(await screen.findByText('Strength')).toBeInTheDocument()
  })

  it('fetches again on navigation', async () => {
    const { rerender } = render(<SessionReminders />)
    await screen.findByText('Strength')
    fetchDueReminders.mockResolvedValue([reminder({ id: 'event-2', title: 'Mobility' })])
    pathname = '/events'
    rerender(<SessionReminders />)
    expect(await screen.findByText('Mobility')).toBeInTheDocument()
    expect(screen.queryByText('Strength')).toBeNull()
    expect(fetchDueReminders).toHaveBeenCalledTimes(2)
  })

  it('fetches again on window focus and drops a reminder no longer due', async () => {
    render(<SessionReminders />)
    await screen.findByText('Strength')
    fetchDueReminders.mockResolvedValue([])
    act(() => {
      fireEvent.focus(window)
    })
    await waitFor(() => expect(screen.queryByText('Strength')).toBeNull())
    expect(fetchDueReminders).toHaveBeenCalledTimes(2)
  })

  it('stops listening for focus once unmounted', async () => {
    const { unmount } = render(<SessionReminders />)
    await waitFor(() => expect(fetchDueReminders).toHaveBeenCalledTimes(1))
    unmount()
    fireEvent.focus(window)
    expect(fetchDueReminders).toHaveBeenCalledTimes(1)
  })

  it('fails soft: a failed fetch shows nothing', async () => {
    const { rerender } = render(<SessionReminders />)
    await screen.findByText('Strength')
    fetchDueReminders.mockRejectedValue(new Error('offline'))
    pathname = '/events'
    rerender(<SessionReminders />)
    await waitFor(() => expect(screen.queryByText('Strength')).toBeNull())
  })

  it('ignores a fetch that answers after a newer one', async () => {
    let answerFirst: (value: readonly DueReminder[]) => void = () => undefined
    fetchDueReminders.mockReturnValueOnce(
      new Promise((resolve) => {
        answerFirst = resolve
      }),
    )
    fetchDueReminders.mockResolvedValueOnce([reminder({ id: 'event-2', title: 'Mobility' })])
    const { rerender } = render(<SessionReminders />)
    pathname = '/events'
    rerender(<SessionReminders />)
    expect(await screen.findByText('Mobility')).toBeInTheDocument()
    await act(async () => {
      answerFirst([reminder()])
      await Promise.resolve()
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

  it('gives the dismiss control a 44px target', async () => {
    render(<SessionReminders />)
    const dismiss = await screen.findByRole('button', { name: 'Dismiss reminder: Strength' })
    expect(dismiss.className).toMatch(/\bsize-11\b/)
    expect(region()).toContainElement(dismiss)
  })
})
