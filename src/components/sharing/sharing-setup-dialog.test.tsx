import { act, cleanup, render, screen, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { SharingSetupDialog } from './sharing-setup-dialog'
import { answerSharingSetup } from '@/server/actions/sharing-setup'
import { setChatOpen } from '@/lib/chat/chat-open'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

vi.mock('@/server/actions/sharing-setup', () => ({ answerSharingSetup: vi.fn() }))
const toastErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
}))

// The splash context is driven per test: the step must wait until the splash
// is settled (ended, or not playing this session) and not active.
const splash = vi.hoisted(() => ({ splashActive: false, splashSettled: true }))
vi.mock('@/components/splash/splash-provider', () => ({
  useSplash: () => ({
    splashActive: splash.splashActive,
    splashSettled: splash.splashSettled,
    showSplash: vi.fn(),
    endSplash: vi.fn(),
    skipSplash: vi.fn(),
  }),
}))

const TITLE = 'Share with friends?'
const BODY =
  'New events and habits you make start shared with friends, details included. Ones already made stay as they are, copies and later weeks of them too, and imported calendars stay private. You can change this any time in Settings.'
const THEMES = ['dark', 'light'] as const
// Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design (the
// focus trap); the same disable every dialog axe test in this repo documents.
const DIALOG_AXE_OPTIONS = { rules: { 'aria-hidden-focus': { enabled: false } } }

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('SharingSetupDialog', () => {
  beforeEach(() => {
    splash.splashActive = false
    splash.splashSettled = true
    vi.mocked(answerSharingSetup).mockReset()
  })

  afterEach(() => {
    document.documentElement.className = ''
    cleanup()
    setChatOpen(false)
  })

  it('asks the question with both answers once the splash is settled', () => {
    render(<SharingSetupDialog />)
    const dialog = screen.getByRole('dialog', { name: TITLE })
    expect(dialog).toHaveAccessibleDescription(BODY)
    expect(screen.getByRole('button', { name: 'Share with friends' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Keep private' })).toBeInTheDocument()
  })

  it('stays closed while the splash is unsettled (before it decides to play)', () => {
    splash.splashSettled = false
    render(<SharingSetupDialog />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('stays closed while the splash is playing, and opens once it ends', () => {
    splash.splashSettled = false
    splash.splashActive = true
    const { rerender } = render(<SharingSetupDialog />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    splash.splashActive = false
    splash.splashSettled = true
    rerender(<SharingSetupDialog />)
    expect(screen.getByRole('dialog', { name: TITLE })).toBeInTheDocument()
  })

  it('waits while the chat popup is open, never covering it, and opens once it closes', () => {
    // cybond-specs#16: "Ask Cy to plan my week" opens the non-modal chat as the
    // first run ends, which is exactly when this step becomes due.
    act(() => setChatOpen(true))
    render(<SharingSetupDialog />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    act(() => setChatOpen(false))
    expect(screen.getByRole('dialog', { name: TITLE })).toBeInTheDocument()
  })

  it('steps aside when the chat opens over an already open step', () => {
    render(<SharingSetupDialog />)
    expect(screen.getByRole('dialog', { name: TITLE })).toBeInTheDocument()
    act(() => setChatOpen(true))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('accepting sends { accept: true } and closes on success', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockResolvedValueOnce({
      data: { accepted: true, sharingSetupAt: new Date() },
    })
    render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Share with friends' }))
    expect(answerSharingSetup).toHaveBeenCalledWith({ accept: true })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('declining sends { accept: false } and closes on success', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockResolvedValueOnce({
      data: { accepted: false, sharingSetupAt: new Date() },
    })
    render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Keep private' }))
    expect(answerSharingSetup).toHaveBeenCalledWith({ accept: false })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a failed answer stays open with an inline alert, announced again on a repeat', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockResolvedValue({
      error: 'Failed to save your answer',
      code: 'failed',
    })
    render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Share with friends' }))
    expect(screen.getByRole('dialog', { name: TITLE })).toBeInTheDocument()
    const alert = screen.getByRole('alert')
    await waitFor(() => expect(alert).toHaveTextContent("Couldn't save your answer. Try again."))
    // The destructive TEXT tone: the base tone measures 3.7:1 on the dark card.
    expect(alert).toHaveClass('text-destructive-text')
    const first = alert.firstElementChild
    const again = screen.getByRole('button', { name: 'Keep private' })
    // A tap while the first answer is still being saved does nothing.
    await waitFor(() => expect(again).toHaveAttribute('aria-disabled', 'false'))
    await user.click(again)
    // A new node for the same text, so screen readers announce it again.
    await waitFor(() => expect(alert.firstElementChild).not.toBe(first))
    expect(alert).toHaveTextContent("Couldn't save your answer. Try again.")
  })

  it('names a rate limit and a signed-out result apart from a failed save', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockResolvedValueOnce({
      error: 'Too many requests',
      code: 'rate_limited',
    })
    render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Keep private' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Too many requests. Wait a moment')
    vi.mocked(answerSharingSetup).mockResolvedValueOnce({
      error: 'Unauthorized',
      code: 'unauthorized',
    })
    await user.click(screen.getByRole('button', { name: 'Keep private' }))
    expect(screen.getByRole('alert')).toHaveTextContent('You are signed out')
  })

  it('shows the generic copy for a failed or invalid answer', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockResolvedValueOnce({
      error: 'Invalid answer',
      code: 'invalid',
    })
    render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Keep private' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save your answer. Try again.")
  })

  it('offers "Not now" only after an error, and it closes the dialog unanswered', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockResolvedValueOnce({
      error: 'Failed to save your answer',
      code: 'failed',
    })
    render(<SharingSetupDialog />)
    expect(screen.queryByRole('button', { name: 'Not now' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Share with friends' }))
    await user.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(answerSharingSetup).toHaveBeenCalledTimes(1)
  })

  it('a thrown action counts as a failed answer, not a crash', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockRejectedValueOnce(new Error('network'))
    render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Keep private' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save your answer. Try again.")
  })

  it('shows only the reload notice for an answer from an older build (cybond-specs#49)', async () => {
    const user = userEvent.setup()
    toastErrorMock.mockReset()
    vi.mocked(answerSharingSetup).mockRejectedValueOnce(
      new UnrecognizedActionError('Server Action not found'),
    )
    render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Keep private' }))
    expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything())
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    // Never trapped: the exit is offered beside the notice and closes it unanswered.
    await user.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(answerSharingSetup).toHaveBeenCalledTimes(1)
  })

  it('marks both answers aria-disabled while one is saving (never natively disabled)', async () => {
    const user = userEvent.setup()
    const pending = deferred<Awaited<ReturnType<typeof answerSharingSetup>>>()
    vi.mocked(answerSharingSetup).mockReturnValueOnce(pending.promise)
    render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Share with friends' }))
    const accept = screen.getByRole('button', { name: 'Share with friends' })
    const decline = screen.getByRole('button', { name: 'Keep private' })
    expect(accept).toHaveAttribute('aria-disabled', 'true')
    expect(decline).toHaveAttribute('aria-disabled', 'true')
    expect(accept).not.toBeDisabled()
    // A second click while saving sends nothing more.
    await user.click(decline)
    expect(answerSharingSetup).toHaveBeenCalledTimes(1)
    await act(async () => {
      pending.resolve({ data: { accepted: true, sharingSetupAt: new Date() } })
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('Escape closes it without an answer', async () => {
    const user = userEvent.setup()
    render(<SharingSetupDialog />)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(answerSharingSetup).not.toHaveBeenCalled()
  })

  it('close then reopen (the next visit) starts fresh, with no stale error', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockResolvedValueOnce({
      error: 'Failed to save your answer',
      code: 'failed',
    })
    const first = render(<SharingSetupDialog />)
    await user.click(screen.getByRole('button', { name: 'Keep private' }))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save your answer. Try again.")
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    first.unmount()

    render(<SharingSetupDialog />)
    expect(screen.getByRole('dialog', { name: TITLE })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(screen.getByRole('button', { name: 'Share with friends' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })

  it('has no axe violations in either theme, with and without the error', async () => {
    const user = userEvent.setup()
    vi.mocked(answerSharingSetup).mockResolvedValueOnce({
      error: 'Failed to save your answer',
      code: 'failed',
    })
    render(<SharingSetupDialog />)
    for (const theme of THEMES) {
      document.documentElement.className = theme
      expect(await axe(document.body, DIALOG_AXE_OPTIONS)).toHaveNoViolations()
    }
    await user.click(screen.getByRole('button', { name: 'Share with friends' }))
    expect(screen.getByRole('alert')).not.toBeEmptyDOMElement()
    for (const theme of THEMES) {
      document.documentElement.className = theme
      expect(await axe(document.body, DIALOG_AXE_OPTIONS)).toHaveNoViolations()
    }
  })
})

describe('SharingSetupDialog — where focus goes after it closes', () => {
  it('goes back to what had focus when it opened', async () => {
    splash.splashSettled = false
    const view = render(
      <main tabIndex={0}>
        <button>Elsewhere</button>
        <SharingSetupDialog />
      </main>,
    )
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' })
    elsewhere.focus()
    splash.splashSettled = true
    view.rerender(
      <main tabIndex={0}>
        <button>Elsewhere</button>
        <SharingSetupDialog />
      </main>,
    )

    await userEvent.keyboard('{Escape}')

    await waitFor(() => expect(elsewhere).toHaveFocus())
  })

  it('goes to the main content when nothing had focus', async () => {
    splash.splashSettled = true
    render(
      <main tabIndex={0}>
        <SharingSetupDialog />
      </main>,
    )

    await userEvent.keyboard('{Escape}')

    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus())
  })
})

describe('SharingSetupDialog — the page it hands focus to', () => {
  const inMain = (): void => {
    splash.splashSettled = true
    render(
      <main tabIndex={0}>
        <button>Elsewhere</button>
        <SharingSetupDialog />
      </main>,
    )
  }

  it('never changes the main content, focused or not', async () => {
    inMain()
    const main = document.querySelector('main')!
    const before = main.outerHTML.slice(0, main.outerHTML.indexOf('>'))
    const opening = (): string => main.outerHTML.slice(0, main.outerHTML.indexOf('>'))

    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(main).toHaveFocus())
    expect(opening()).toBe(before)
    act(() => main.blur())
    expect(opening()).toBe(before)
    act(() => main.focus())
    await userEvent.tab()

    expect(main).not.toHaveFocus()
    expect(opening()).toBe(before)
  })

  it('does not scroll the control it returns to after a pointer press', async () => {
    splash.splashSettled = false
    const tree = (
      <main tabIndex={0}>
        <button>Elsewhere</button>
        <SharingSetupDialog />
      </main>
    )
    const view = render(tree)
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' })
    elsewhere.focus()
    splash.splashSettled = true
    view.rerender(
      <main tabIndex={0}>
        <button>Elsewhere</button>
        <SharingSetupDialog />
      </main>,
    )
    const focus = vi.spyOn(elsewhere, 'focus')

    // The return runs a tick after the close: the press lands in between.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    fireEvent.pointerDown(document.body)

    await waitFor(() => expect(focus).toHaveBeenCalledWith({ preventScroll: true }))
  })

  it('leaves focus to the chat that opened over it', async () => {
    inMain()
    const composer = document.body.appendChild(document.createElement('textarea'))

    act(() => setChatOpen(true))
    composer.focus()
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))

    expect(composer).toHaveFocus()
    composer.remove()
  })

  it('goes to the main content when the page itself had focus before it', async () => {
    splash.splashSettled = false
    const tree = (
      <main tabIndex={0}>
        <SharingSetupDialog />
      </main>
    )
    const view = render(tree)
    const main = screen.getByRole('main')
    main.focus()
    splash.splashSettled = true
    view.rerender(
      <main tabIndex={0}>
        <SharingSetupDialog />
      </main>,
    )

    await userEvent.keyboard('{Escape}')

    await waitFor(() => expect(main).toHaveFocus())
    expect(main).toHaveAttribute('tabindex', '0')
  })
})
