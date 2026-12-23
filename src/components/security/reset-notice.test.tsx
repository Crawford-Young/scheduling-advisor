import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/lib/ui'
import { cancelMyReset, fetchMyReset } from '@/server/actions/mfa-reset'
import { ResetNotice } from './reset-notice'

vi.mock('@/server/actions/mfa-reset', () => ({ cancelMyReset: vi.fn(), fetchMyReset: vi.fn() }))
const { leaveFor } = vi.hoisted(() => ({ leaveFor: vi.fn() }))
vi.mock('@/lib/use-leaving', () => ({ useLeaving: () => ({ leaving: false, leaveFor }) }))

const NOW = new Date('2026-05-04T12:00:00')
const LATER = new Date('2026-05-07T09:30:00').toISOString()
const LAPSES = new Date('2026-05-14T09:30:00').toISOString()
const waiting = { readyAt: LATER, lapsesAt: LAPSES, cancelHere: true }
const cancelButton = (): HTMLElement => screen.getByRole('button', { name: 'Cancel the reset' })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.spyOn(toast, 'success').mockReturnValue('t')
  vi.spyOn(toast, 'error').mockReturnValue('t')
  vi.mocked(fetchMyReset).mockResolvedValue(waiting)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const show = (): ReturnType<typeof render> =>
  render(
    <>
      <ResetNotice />
      <main />
    </>,
  )

describe('ResetNotice', () => {
  it('says nothing while no reset runs', async () => {
    vi.mocked(fetchMyReset).mockResolvedValue(null)
    show()
    await waitFor(() => expect(fetchMyReset).toHaveBeenCalledOnce())
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('says when it can be finished, and cancels it', async () => {
    vi.mocked(cancelMyReset).mockResolvedValue({ done: true })
    const { container } = show()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'They can finish it from Thu, May 7, 9:30 AM. If it is not you, cancel it.',
    )
    expect(await axe(container)).toHaveNoViolations()
    fireEvent.click(cancelButton())
    await waitFor(() => expect(screen.queryByRole('region')).not.toBeInTheDocument())
    expect(toast.success).toHaveBeenCalledWith('The reset is cancelled.')
    expect(screen.getByRole('main')).toHaveFocus()
  })

  it('says so when the wait is over', async () => {
    vi.setSystemTime(new Date('2026-05-08T00:00:00'))
    show()
    expect(await screen.findByRole('alert')).toHaveTextContent('They can finish it now')
  })

  it('points to the email when a device can no longer cancel it', async () => {
    vi.mocked(fetchMyReset).mockResolvedValue({ ...waiting, cancelHere: false })
    show()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'cancel it with the link in the email we sent you, or sign out and in again with your second step.',
    )
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('says why it could not be cancelled, and looks again', async () => {
    vi.mocked(cancelMyReset).mockResolvedValue({ error: 'That reset is already over.' })
    show()
    await screen.findByRole('alert')
    vi.mocked(fetchMyReset).mockResolvedValue(null)
    cancelButton().focus()
    fireEvent.click(cancelButton())
    await waitFor(() => expect(screen.queryByRole('region')).not.toBeInTheDocument())
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('That reset is already over.')
    expect(screen.getByRole('main')).toHaveFocus()
  })

  it('goes to confirm who they are when that was a while ago', async () => {
    vi.mocked(cancelMyReset).mockResolvedValue({ confirm: '/login/verify' })
    show()
    await screen.findByRole('alert')
    fireEvent.click(cancelButton())
    await waitFor(() => expect(leaveFor).toHaveBeenCalledWith('/login/verify'))
    expect(screen.getByRole('region')).toBeInTheDocument()
  })

  it('looks again on coming back, once per return, and keeps the notice when that fails', async () => {
    show()
    await screen.findByRole('alert')
    fireEvent.focus(window)
    expect(fetchMyReset).toHaveBeenCalledOnce()
    vi.setSystemTime(new Date(NOW.getTime() + 60_000))
    vi.mocked(fetchMyReset).mockRejectedValueOnce(new Error('offline'))
    await act(async () => {
      fireEvent.focus(window)
      fireEvent(document, new Event('visibilitychange'))
    })
    expect(fetchMyReset).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('alert')).toBeInTheDocument()
    vi.setSystemTime(new Date(NOW.getTime() + 120_000))
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    fireEvent(document, new Event('visibilitychange'))
    expect(fetchMyReset).toHaveBeenCalledTimes(2)
  })

  it('ignores an answer older than the newest question', async () => {
    let answerFirst: (reset: typeof waiting | null) => void = () => undefined
    vi.mocked(fetchMyReset).mockReturnValueOnce(
      new Promise((resolve) => {
        answerFirst = resolve
      }),
    )
    vi.mocked(fetchMyReset).mockResolvedValueOnce(null)
    show()
    vi.setSystemTime(new Date(NOW.getTime() + 60_000))
    await act(async () => void fireEvent.focus(window))
    await act(async () => answerFirst(waiting))
    expect(fetchMyReset).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })
})
