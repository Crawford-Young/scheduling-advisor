import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { CheckInProposalCard } from './check-in-proposal-card'
import type { CheckInProposal } from '@/lib/chat/check-in-proposal'
import { isSignedOutActionError, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { saveWalkCheckIn } from '@/server/actions/session-walk'

vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))
const noticeSignedOutMock = vi.hoisted(() => vi.fn<(error: unknown) => boolean>())
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: noticeSignedOutMock }))

const saveMock = vi.mocked(saveWalkCheckIn)
const EVENT = '11111111-1111-4111-8111-111111111111'
const GENERIC = "Couldn't save the check-in. Try again."

const PROPOSAL: CheckInProposal = {
  eventId: EVENT,
  title: 'Strength',
  startAt: '2026-12-26T09:00:00.000Z',
  planVersion: 'v1',
  routeId: 'main',
  results: [
    {
      itemId: 'squat',
      status: 'partial',
      actual: { kind: 'sets', reps: [8, 8, 3] },
      note: 'last one hard',
    },
    { itemId: 'jog', status: 'skipped' },
  ],
  lines: [
    { name: 'Squat', planned: '3 × 8', actual: 'Reps per set: 8, 8, 3' },
    { name: 'Jog', planned: '20 min' },
  ],
}
const SUMMARY = 'Check in Strength: 1 partly, 1 skipped'

const confirm = (): void =>
  void fireEvent.click(screen.getByRole('button', { name: `Confirm: ${SUMMARY}` }))
const deny = (): void =>
  void fireEvent.click(screen.getByRole('button', { name: `Deny: ${SUMMARY}` }))

beforeEach(() => {
  saveMock.mockReset()
  saveMock.mockResolvedValue({ data: { savedAt: '2026-12-26T10:00:00.000Z' } })
  noticeSignedOutMock.mockReset()
  noticeSignedOutMock.mockImplementation((error) => isSignedOutActionError(error))
})
afterEach(() => {
  document.documentElement.classList.remove('dark')
})

describe('CheckInProposalCard', () => {
  it('shows what would be saved for every item, and saves nothing by being shown', () => {
    render(<CheckInProposalCard proposal={PROPOSAL} append={vi.fn()} />)
    expect(screen.getByText('Check-in for Strength')).toBeInTheDocument()
    const [squat, jog, ...rest] = screen.getAllByRole('listitem')
    expect(rest).toHaveLength(0)
    expect(within(squat!).getByText('Squat')).toBeInTheDocument()
    expect(within(squat!).getByText('Partly')).toBeInTheDocument()
    expect(squat).toHaveTextContent('Reps per set: 8, 8, 3')
    expect(squat).toHaveTextContent('Planned: 3 × 8')
    expect(squat).toHaveTextContent('Note: last one hard')
    expect(within(jog!).getByText('Skipped')).toBeInTheDocument()
    expect(jog).toHaveTextContent('Planned: 20 min')
    expect(jog).not.toHaveTextContent('Note:')
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('says a weight can carry over only when it can', () => {
    const line = 'Weights you log can carry over to later sessions in this series.'
    const { rerender } = render(<CheckInProposalCard proposal={PROPOSAL} />)
    expect(screen.queryByText(line)).toBeNull()
    rerender(<CheckInProposalCard proposal={{ ...PROPOSAL, weightCarries: true }} />)
    expect(screen.getByText(line)).toBeInTheDocument()
  })

  it('names the route only when the plan offers a choice', () => {
    const { rerender } = render(<CheckInProposalCard proposal={PROPOSAL} />)
    expect(screen.queryByText('Short version')).toBeNull()
    rerender(<CheckInProposalCard proposal={{ ...PROPOSAL, routeName: 'Short version' }} />)
    expect(screen.getByText('Short version')).toBeInTheDocument()
  })

  it('renders every field as text, never as markup', () => {
    const markup = '<img src=x onerror=alert(1)>'
    const { container } = render(
      <CheckInProposalCard
        proposal={{
          ...PROPOSAL,
          title: markup,
          routeName: markup,
          results: [{ itemId: 'jog', status: 'skipped', note: markup }],
          lines: [{ name: markup, planned: markup }],
        }}
      />,
    )
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('listitem')).toHaveTextContent(markup)
  })

  it('Confirm saves exactly what the card holds, then tells Cy and links the session', async () => {
    const append = vi.fn()
    render(<CheckInProposalCard proposal={PROPOSAL} append={append} />)
    confirm()
    expect(await screen.findByText('Saved')).toBeInTheDocument()
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(saveMock).toHaveBeenCalledWith({
      eventId: EVENT,
      startAt: PROPOSAL.startAt,
      planVersion: 'v1',
      routeId: 'main',
      results: PROPOSAL.results,
    })
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: '[CONFIRMED] Checked in Strength: 1 partly, 1 skipped',
    })
    expect(screen.getByRole('link', { name: 'Open the session' })).toHaveAttribute(
      'href',
      `/sessions/${EVENT}`,
    )
    expect(screen.queryByRole('button')).toBeNull()
  })

  // Retrying a stale card can only be refused again, so it offers the session instead.
  it('says why a stale card is refused, with the session and no Retry', async () => {
    const append = vi.fn()
    saveMock.mockResolvedValue({
      error: 'This session is already checked in.',
      refused: 'changed',
    })
    render(<CheckInProposalCard proposal={PROPOSAL} append={append} />)
    confirm()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This session is already checked in.',
    )
    expect(append).not.toHaveBeenCalled()
    expect(screen.queryByText('Saved')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    const link = screen.getByRole('link', { name: 'Open the session' })
    expect(link).toHaveAttribute('href', `/sessions/${EVENT}`)
    await waitFor(() => expect(link).toHaveFocus())
  })

  it('offers neither once the session is gone', async () => {
    saveMock.mockResolvedValue({
      error: 'This session is no longer on your calendar.',
      refused: 'gone',
    })
    render(<CheckInProposalCard proposal={PROPOSAL} />)
    confirm()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This session is no longer on your calendar.',
    )
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('announces the save and hands focus to the session link', async () => {
    render(<CheckInProposalCard proposal={PROPOSAL} />)
    // There before the save: a live region that appears with its text may go unread.
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()
    screen.getByRole('button', { name: `Confirm: ${SUMMARY}` }).focus()
    confirm()
    await waitFor(() => expect(status).toHaveTextContent('Saved'))
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Open the session' })).toHaveFocus(),
    )
  })

  it('leaves the focus of someone who is already typing elsewhere', async () => {
    render(
      <>
        <CheckInProposalCard proposal={PROPOSAL} />
        <input aria-label="Message" />
      </>,
    )
    confirm()
    screen.getByRole('textbox', { name: 'Message' }).focus()
    await screen.findByText('Saved')
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus()
  })

  it('shows a plain line for a thrown save or a field-error map, and Retry saves', async () => {
    saveMock.mockRejectedValueOnce(new Error('network down'))
    saveMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
    render(<CheckInProposalCard proposal={PROPOSAL} />)
    confirm()
    expect(await screen.findByRole('alert')).toHaveTextContent(GENERIC)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('alert')).toHaveTextContent(GENERIC)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Saved')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('leaves the card open when the save was refused as signed out', async () => {
    saveMock.mockRejectedValue(new Error(SIGNED_OUT_ACTION_MESSAGE))
    render(<CheckInProposalCard proposal={PROPOSAL} />)
    confirm()
    await waitFor(() => expect(noticeSignedOutMock).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: `Confirm: ${SUMMARY}` })).toBeEnabled(),
    )
  })

  it('Deny takes a reason to Cy and saves nothing', () => {
    const append = vi.fn()
    render(<CheckInProposalCard proposal={PROPOSAL} append={append} />)
    deny()
    fireEvent.change(screen.getByRole('textbox', { name: 'Why not? (optional)' }), {
      target: { value: 'the jog was 10 min' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: `[DENY] ${SUMMARY} reason: the jog was 10 min`,
      reason: 'the jog was 10 min',
    })
    expect(screen.getByText('Declined')).toBeInTheDocument()
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('Cancel puts the card back and drops the reason', () => {
    render(<CheckInProposalCard proposal={PROPOSAL} />)
    deny()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('textbox')).toBeNull()
    deny()
    expect(screen.getByRole('textbox')).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(screen.getByText('Declined')).toBeInTheDocument()
  })

  // Each press takes its own button away: a keyboard user must land on what is next.
  // Focus moves in an effect after the draw, so a save's answer is waited for.
  describe('keyboard focus after a press', () => {
    const press = (name: string): void => {
      const button = screen.getByRole('button', { name })
      button.focus()
      fireEvent.click(button)
    }
    const openDeny = (): void => press(`Deny: ${SUMMARY}`)
    /** What a browser does as the focused button turns disabled; happy-dom keeps the focus. */
    const loseFocus = (): void => {
      const other = document.body.appendChild(document.createElement('button'))
      other.focus()
      other.remove()
      expect(document.body).toHaveFocus()
    }

    it('goes back to Deny on Cancel', () => {
      render(<CheckInProposalCard proposal={PROPOSAL} />)
      openDeny()
      press('Cancel')
      expect(screen.getByRole('button', { name: `Deny: ${SUMMARY}` })).toHaveFocus()
    })

    it('goes to the answer on Send', () => {
      render(<CheckInProposalCard proposal={PROPOSAL} />)
      openDeny()
      press('Send')
      expect(document.activeElement).toHaveTextContent(/^Declined$/)
    })

    it('goes to Retry after a failed save, and again after a failed Retry', async () => {
      saveMock.mockResolvedValue({ error: 'Too many requests' })
      render(<CheckInProposalCard proposal={PROPOSAL} />)
      press(`Confirm: ${SUMMARY}`)
      const retry = await screen.findByRole('button', { name: 'Retry' })
      await waitFor(() => expect(retry).toHaveFocus())
      press('Retry')
      loseFocus()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled())
      await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus())
    })

    it('goes to the message when the session is gone, which leaves nothing to press', async () => {
      saveMock.mockResolvedValue({ error: 'No longer on your calendar.', refused: 'gone' })
      render(<CheckInProposalCard proposal={PROPOSAL} />)
      press(`Confirm: ${SUMMARY}`)
      const message = await screen.findByRole('alert')
      await waitFor(() => expect(message).toHaveFocus())
    })

    it('goes back to Confirm when the save was refused as signed out', async () => {
      saveMock.mockRejectedValue(new Error(SIGNED_OUT_ACTION_MESSAGE))
      render(<CheckInProposalCard proposal={PROPOSAL} />)
      press(`Confirm: ${SUMMARY}`)
      const button = screen.getByRole('button', { name: `Confirm: ${SUMMARY}` })
      loseFocus()
      await waitFor(() => expect(button).toBeEnabled())
      await waitFor(() => expect(button).toHaveFocus())
    })

    it('stays where it was when the press did not have it', async () => {
      saveMock.mockResolvedValue({ error: 'Too many requests' })
      render(<CheckInProposalCard proposal={PROPOSAL} />)
      deny()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      ;(document.activeElement as HTMLElement).blur()
      expect(document.body).toHaveFocus()
      confirm()
      await screen.findByRole('alert')
      expect(document.body).toHaveFocus()
    })

    it('stays where the person has moved it since', async () => {
      saveMock.mockResolvedValue({ error: 'Too many requests' })
      render(
        <>
          <CheckInProposalCard proposal={PROPOSAL} />
          <input aria-label="Message" />
        </>,
      )
      press(`Confirm: ${SUMMARY}`)
      screen.getByRole('textbox', { name: 'Message' }).focus()
      await screen.findByRole('alert')
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus()
    })
  })

  it.each(['light', 'dark'])(
    'has no axe violations while pending, denying, on an error and once saved (%s)',
    async (theme) => {
      document.documentElement.classList.toggle('dark', theme === 'dark')
      saveMock.mockResolvedValueOnce({ error: 'Too many requests' })
      render(
        <main>
          <CheckInProposalCard proposal={PROPOSAL} />
        </main>,
      )
      expect(await axe(document.body)).toHaveNoViolations()
      deny()
      expect(await axe(document.body)).toHaveNoViolations()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      confirm()
      await screen.findByRole('alert')
      expect(await axe(document.body)).toHaveNoViolations()
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await screen.findByText('Saved')
      expect(await axe(document.body)).toHaveNoViolations()
    },
  )

  it.each(['light', 'dark'])('has no axe violations once refused for good (%s)', async (theme) => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    saveMock.mockResolvedValue({ error: 'The plan has changed.', refused: 'changed' })
    render(
      <main>
        <CheckInProposalCard proposal={PROPOSAL} />
      </main>,
    )
    confirm()
    await screen.findByRole('alert')
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
