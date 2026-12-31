import * as React from 'react'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { UNSURE_LOG } from '@/components/goals/unsure-log'
import { ENTRY_SAVE_FAILED } from '@/lib/schemas/goals'
import { MeasureProposalCard } from './measure-proposal-card'
import { logMeasureEntry } from '@/server/actions/measures'
import { HIT_AREA_44_CLASS } from '@/lib/hit-area'
import type { MeasureEntryProposal } from '@/lib/chat/measure-proposal'
import { isSignedOutActionError, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', () => ({
  Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Badge: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...rest}>{children}</button>
  ),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  toast: { error: toastErrorMock },
}))

vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))

// #485: the proxy answers a signed-out server action 401, thrown as this error.
const SIGNED_OUT = new Error(SIGNED_OUT_ACTION_MESSAGE)
const noticeSignedOutMock = vi.hoisted(() => vi.fn<(error: unknown) => boolean>())
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: noticeSignedOutMock }))

const logMeasureEntryMock = vi.mocked(logMeasureEntry)

const MEASURE_ID = '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const THEMES = ['light', 'dark'] as const

function proposal(overrides: Partial<MeasureEntryProposal> = {}): MeasureEntryProposal {
  return {
    measureId: MEASURE_ID,
    measureName: 'Body weight',
    value: 79.4,
    unit: 'kg',
    date: '2027-02-14',
    amount: '79.4 kg',
    ...overrides,
  }
}

describe('MeasureProposalCard', () => {
  beforeEach(() => {
    logMeasureEntryMock.mockReset()
    logMeasureEntryMock.mockResolvedValue({ data: { id: 'entry-1' } })
    noticeSignedOutMock.mockReset()
    noticeSignedOutMock.mockImplementation((error) => isSignedOutActionError(error))
    toastErrorMock.mockReset()
  })

  afterEach(() => {
    document.documentElement.classList.remove('dark')
  })

  it('shows the measure name, the value with its unit and the day', () => {
    render(<MeasureProposalCard proposal={proposal()} />)
    expect(screen.getByText('Body weight')).toBeInTheDocument()
    expect(screen.getByText('79.4 kg')).toBeInTheDocument()
    expect(screen.getByText('Feb 14, 2027')).toBeInTheDocument()
  })

  it('gives Confirm and Deny a 44px hit area on their 32px circles, 12px apart', () => {
    render(<MeasureProposalCard proposal={proposal()} />)
    const confirm = screen.getByRole('button', { name: /^Confirm/ })
    const deny = screen.getByRole('button', { name: /^Deny/ })
    for (const button of [confirm, deny]) {
      expect(button).toHaveClass('h-8', 'w-8', ...HIT_AREA_44_CLASS.split(' '))
    }
    expect(confirm.parentElement).toHaveClass('gap-3')
  })

  it('writes nothing by being shown', () => {
    render(<MeasureProposalCard proposal={proposal()} append={vi.fn()} />)
    expect(logMeasureEntryMock).not.toHaveBeenCalled()
  })

  it('renders every field as text, never as markup', () => {
    const { container } = render(
      <MeasureProposalCard
        proposal={proposal({
          measureName: '<img src=x onerror=alert(1)>',
          amount: '<b>79.4</b> kg',
        })}
      />,
    )
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument()
    expect(screen.getByText('<b>79.4</b> kg')).toBeInTheDocument()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('b')).toBeNull()
  })

  it('Confirm logs the entry through the server action as a Cy entry, with no user id', async () => {
    const append = vi.fn()
    render(<MeasureProposalCard proposal={proposal()} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm: Log 79.4 kg for Body weight' }))
    await screen.findByText('Logged')
    expect(logMeasureEntryMock).toHaveBeenCalledTimes(1)
    expect(logMeasureEntryMock).toHaveBeenCalledWith({
      measureId: MEASURE_ID,
      value: 79.4,
      unit: 'kg',
      date: '2027-02-14',
      source: 'cy',
    })
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[CONFIRMED] Logged 79.4 kg for Body weight on 2027-02-14',
    })
    expect(screen.queryByRole('button', { name: /confirm/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull()
  })

  it.each([
    [
      'no answer came',
      () => logMeasureEntryMock.mockRejectedValue(new TypeError('Failed to fetch')),
    ],
    [
      'the write answered that it failed',
      () => logMeasureEntryMock.mockResolvedValue({ error: ENTRY_SAVE_FAILED }),
    ],
  ])('says it cannot tell and offers no second log when %s', async (_name, answer) => {
    answer()
    const append = vi.fn()
    render(<MeasureProposalCard proposal={proposal()} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(UNSURE_LOG)
    // Nothing left to press but Reload: no Confirm, Deny or Retry.
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Reload'])
    expect(logMeasureEntryMock).toHaveBeenCalledOnce()
    expect(append).not.toHaveBeenCalled()
    expect(screen.queryByText('Logged')).toBeNull()
  })

  it('says the app was updated and keeps the proposal open when the tab runs an older build (cybond-specs#49)', async () => {
    // A deploy since this tab loaded: the server no longer knows the action id.
    logMeasureEntryMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    const append = vi.fn()
    render(<MeasureProposalCard proposal={proposal()} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledOnce())
    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    // No "Couldn't log the entry. Try again.": a retry in this tab fails again.
    await waitFor(() => expect(screen.getByRole('button', { name: /confirm/i })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(append).not.toHaveBeenCalled()
  })

  it('shows the signed-out notice and keeps the proposal open when the session has ended', async () => {
    logMeasureEntryMock.mockRejectedValue(SIGNED_OUT)
    const append = vi.fn()
    render(<MeasureProposalCard proposal={proposal()} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(noticeSignedOutMock).toHaveBeenCalledExactlyOnceWith(SIGNED_OUT))
    // No "Try again": a retry signed out is refused again.
    await waitFor(() => expect(screen.getByRole('button', { name: /confirm/i })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(append).not.toHaveBeenCalled()
  })

  it('sends no unit for a measure that takes none', async () => {
    render(
      <MeasureProposalCard
        proposal={proposal({
          measureName: 'Push-ups',
          value: 12,
          unit: undefined,
          amount: '12 reps',
        })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await screen.findByText('Logged')
    expect(logMeasureEntryMock).toHaveBeenCalledWith({
      measureId: MEASURE_ID,
      value: 12,
      date: '2027-02-14',
      source: 'cy',
    })
  })

  it('cannot be confirmed twice while the first write is in flight', async () => {
    let resolve: (value: { data: { id: string } }) => void = () => undefined
    logMeasureEntryMock.mockReturnValue(new Promise((done) => (resolve = done)))
    render(<MeasureProposalCard proposal={proposal()} />)
    const confirm = screen.getByRole('button', { name: /confirm/i })
    fireEvent.click(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())
    expect(screen.getByRole('button', { name: /deny/i })).toBeDisabled()
    fireEvent.click(confirm)
    resolve({ data: { id: 'entry-1' } })
    await screen.findByText('Logged')
    expect(logMeasureEntryMock).toHaveBeenCalledTimes(1)
  })

  it('cannot be declined from an open reason form while the write is in flight', async () => {
    let resolve: (value: { data: { id: string } }) => void = () => undefined
    logMeasureEntryMock.mockReturnValue(new Promise((done) => (resolve = done)))
    const append = vi.fn()
    render(<MeasureProposalCard proposal={proposal()} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(append).not.toHaveBeenCalled()
    resolve({ data: { id: 'entry-1' } })
    await screen.findByText('Logged')
    expect(append).not.toHaveBeenCalledWith(expect.objectContaining({ reason: expect.anything() }))
  })

  it('Deny writes nothing and sends the reason', () => {
    const append = vi.fn()
    render(<MeasureProposalCard proposal={proposal()} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: 'Deny: Log 79.4 kg for Body weight' }))
    fireEvent.change(screen.getByPlaceholderText('Why not? (optional)'), {
      target: { value: 'it was 80.1' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(screen.getByText('Declined')).toBeInTheDocument()
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[DENY] Log 79.4 kg for Body weight on 2027-02-14 reason: it was 80.1',
      reason: 'it was 80.1',
    })
    expect(logMeasureEntryMock).not.toHaveBeenCalled()
  })

  it('Deny with no reason names the declined entry (cybond-specs#52)', () => {
    const append = vi.fn()
    render(<MeasureProposalCard proposal={proposal()} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[DENY] Log 79.4 kg for Body weight on 2027-02-14',
      reason: '',
    })
    expect(logMeasureEntryMock).not.toHaveBeenCalled()
  })

  it('Cancel returns to the pending card with the reason cleared', () => {
    render(<MeasureProposalCard proposal={proposal()} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.change(screen.getByPlaceholderText('Why not? (optional)'), {
      target: { value: 'typo' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: /confirm/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    expect(screen.getByPlaceholderText('Why not? (optional)')).toHaveValue('')
  })

  it("shows the action's refusal, appends nothing and offers a retry", async () => {
    logMeasureEntryMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const append = vi.fn()
    render(<MeasureProposalCard proposal={proposal()} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests')
    expect(append).not.toHaveBeenCalled()
    expect(screen.queryByText('Logged')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Logged')
    expect(logMeasureEntryMock).toHaveBeenCalledTimes(2)
    expect(append).toHaveBeenCalledTimes(1)
  })

  it('shows a plain line when the refusal is not a sentence (a field error map)', async () => {
    logMeasureEntryMock.mockResolvedValueOnce({ error: { fieldErrors: { value: ['Too big'] } } })
    render(<MeasureProposalCard proposal={proposal()} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "This entry can't be logged as Cy wrote it. Trying again won't help. Ask Cy again.",
    )
  })

  it('works with no append handler', async () => {
    render(<MeasureProposalCard proposal={proposal()} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(await screen.findByText('Logged')).toBeInTheDocument()
  })

  it.each(THEMES)(
    'has no axe violations while pending, while denying, on an error and once logged (%s)',
    async (theme) => {
      document.documentElement.classList.toggle('dark', theme === 'dark')
      logMeasureEntryMock.mockResolvedValueOnce({ error: 'Too many requests' })
      render(
        <main>
          <MeasureProposalCard proposal={proposal()} />
        </main>,
      )
      expect(await axe(document.body)).toHaveNoViolations()
      fireEvent.click(screen.getByRole('button', { name: /deny/i }))
      expect(await axe(document.body)).toHaveNoViolations()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      await screen.findByRole('alert')
      expect(await axe(document.body)).toHaveNoViolations()
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await screen.findByText('Logged')
      expect(await axe(document.body)).toHaveNoViolations()
    },
  )
})

describe('MeasureProposalCard — focus after Confirm', () => {
  beforeEach(() => {
    logMeasureEntryMock.mockReset()
    noticeSignedOutMock.mockReset()
    noticeSignedOutMock.mockImplementation((error) => isSignedOutActionError(error))
  })

  async function pressConfirm(): Promise<void> {
    const user = userEvent.setup()
    screen.getByRole('button', { name: /^Confirm/ }).focus()
    await user.keyboard('{Enter}')
  }

  it.each([
    ['logged', () => logMeasureEntryMock.mockResolvedValue({ data: { id: 'e1' } }), 'Logged'],
    [
      'lost',
      () => logMeasureEntryMock.mockRejectedValue(new TypeError('Failed to fetch')),
      UNSURE_LOG,
    ],
    [
      'failed',
      () => logMeasureEntryMock.mockResolvedValue({ error: ENTRY_SAVE_FAILED }),
      UNSURE_LOG,
    ],
    [
      'refused for good',
      () => logMeasureEntryMock.mockResolvedValue({ error: 'Measure not found' }),
      'Measure not found',
    ],
  ])(
    'moves focus to what took the button’s place when the answer is %s',
    async (_n, answer, text) => {
      answer()
      render(<MeasureProposalCard proposal={proposal()} />)
      await pressConfirm()
      await waitFor(() => expect(document.activeElement).toHaveTextContent(text))
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).toHaveAttribute('tabindex', '-1')
    },
  )

  it('gives Retry the focus after a refusal that may pass, and after the next one', async () => {
    logMeasureEntryMock.mockResolvedValue({ error: 'Too many requests' })
    render(<MeasureProposalCard proposal={proposal()} />)
    await pressConfirm()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus())
    await userEvent.setup().keyboard('{Enter}')
    await waitFor(() => expect(logMeasureEntryMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus())
  })

  it('does not scroll back to the card after a press with the pointer', async () => {
    logMeasureEntryMock.mockResolvedValue({ data: { id: 'e1' } })
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    render(<MeasureProposalCard proposal={proposal()} />)
    await userEvent.setup().click(screen.getByRole('button', { name: /^Confirm/ }))
    await waitFor(() => expect(document.activeElement).toHaveTextContent('Logged'))
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
    focus.mockRestore()
  })

  it('leaves focus where the person moved it while the write was out', async () => {
    let answer: (result: { data: { id: string } }) => void = () => undefined
    logMeasureEntryMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    render(
      <>
        <MeasureProposalCard proposal={proposal()} />
        <input aria-label="elsewhere" />
      </>,
    )
    await pressConfirm()
    screen.getByRole('textbox', { name: 'elsewhere' }).focus()
    await act(async () => answer({ data: { id: 'e1' } }))
    expect(screen.getByRole('textbox', { name: 'elsewhere' })).toHaveFocus()
  })

  it('takes no focus for a press made from outside the card', async () => {
    logMeasureEntryMock.mockResolvedValue({ data: { id: 'e1' } })
    render(<MeasureProposalCard proposal={proposal()} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Confirm/ }))
    })
    expect(screen.getByText('Logged')).toBeInTheDocument()
    expect(document.body).toHaveFocus()
  })

  it('gives Confirm its focus back when the press is refused before anything is sent', async () => {
    let fail: (error: Error) => void = () => undefined
    logMeasureEntryMock.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)))
    render(<MeasureProposalCard proposal={proposal()} />)
    await pressConfirm()
    // A browser drops focus from the button once it is disabled.
    const confirm = screen.getByRole('button', { name: /^Confirm/ })
    const passing = document.body.appendChild(document.createElement('button'))
    act(() => {
      passing.focus()
      passing.remove()
    })
    expect(document.body).toHaveFocus()
    await act(async () => fail(new Error(SIGNED_OUT_ACTION_MESSAGE)))
    expect(confirm).toHaveFocus()
  })
})
