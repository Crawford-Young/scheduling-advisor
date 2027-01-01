import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NewEventButton } from '@/components/events/new-event-button'
import {
  DAY_WINDOWS,
  everyFieldSent,
  fillEveryField,
  NOW,
} from '../../../tests/fixtures/one-add-form'

// cybond-specs#87: "New event" on the Events page opens the form the calendar's
// Add opens. A repeating, tracked series set up through it sends every field
// the old habit form could set, as that form sent it.

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

const mockCreateSeries = vi.hoisted(() => vi.fn())

vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: mockCreateSeries }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
}))

describe('NewEventButton: a repeating, tracked series', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(NOW)
    mockCreateSeries.mockReset().mockResolvedValue({ data: { id: 'series-1' } })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('sends every field of a weekly series as the habit form did', async () => {
    const user = userEvent.setup()
    render(<NewEventButton dayWindows={DAY_WINDOWS} use24h defaultVisibility="private" />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'New event' })).toBeInTheDocument()

    await fillEveryField(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }))

    await vi.waitFor(() => expect(mockCreateSeries).toHaveBeenCalledTimes(1), { timeout: 5000 })
    expect(mockCreateSeries.mock.calls[0]![0]).toEqual(everyFieldSent())
  }, 30_000)
})
