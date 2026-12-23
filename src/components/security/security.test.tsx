import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { redirect } from 'next/navigation'
import { Component, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noticeActionError } from '@/lib/action-error-notice'
import { makePasskey } from '@/lib/passkey-browser'
import { toast } from '@/lib/ui'
import {
  addAuthenticator,
  addPasskey,
  deleteAuthenticator,
  deletePasskey,
  endDevice,
  endEveryDevice,
  linkGoogle,
  makeRecoveryCodes,
  markCodesSaved,
  startAddingAuthenticator,
  startAddingPasskey,
  unlinkGoogle,
} from '@/server/actions/security'
import { AuthenticatorSetup } from './authenticator-setup'
import { DeviceList } from './device-list'
import { GoogleSignIn } from './google-sign-in'
import { PasskeyList } from './passkey-list'
import { RecoveryCodes } from './recovery-codes'

const replace = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ replace }),
}))
vi.mock('@/lib/action-error-notice', () => ({ noticeActionError: vi.fn(() => false) }))
vi.mock('@/lib/passkey-browser', () => ({ makePasskey: vi.fn() }))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('@/server/actions/security', () => ({
  addAuthenticator: vi.fn(),
  addPasskey: vi.fn(),
  deleteAuthenticator: vi.fn(),
  deletePasskey: vi.fn(),
  endDevice: vi.fn(),
  endEveryDevice: vi.fn(),
  linkGoogle: vi.fn(),
  makeRecoveryCodes: vi.fn(),
  markCodesSaved: vi.fn(),
  startAddingAuthenticator: vi.fn(),
  startAddingPasskey: vi.fn(),
  unlinkGoogle: vi.fn(),
}))

const CODES = ['AAAA-BBBB', 'CCCC-DDDD']
const REMOVAL = 'What removing it means.'
const PASSKEY = { id: 'p1', name: 'Chrome on Mac', detail: 'Added Dec 1, 2026' }
const CONFIRM = { confirm: '/login/verify?callbackUrl=%2Fsettings%2Fsecurity' }
const assign = vi.fn()
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(markCodesSaved).mockResolvedValue({ saved: true })
  vi.stubGlobal('location', { ...window.location, assign })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Presses a button that asks first, checks what it says, and goes ahead. */
async function pressAndConfirm(name: string, says: string): Promise<void> {
  const user = userEvent.setup()
  await user.click(button(name))
  const dialog = screen.getByRole('alertdialog')
  expect(dialog).toHaveAccessibleDescription(says)
  await user.click(within(dialog).getAllByRole('button')[1]!)
}

describe('PasskeyList', () => {
  const options = { challenge: 'abc' } as never

  beforeEach(() => {
    vi.mocked(startAddingPasskey).mockResolvedValue({ options })
    vi.mocked(makePasskey).mockResolvedValue({ answer: { id: 'a' } as never })
    vi.mocked(addPasskey).mockResolvedValue({ recoveryCodes: null })
  })

  it('lists what there is, with nothing to list at first', async () => {
    const { container, rerender } = render(<PasskeyList passkeys={[]} removal={REMOVAL} />)
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    rerender(<PasskeyList passkeys={[PASSKEY]} removal={REMOVAL} />)
    expect(screen.getByRole('listitem')).toHaveTextContent('Chrome on MacAdded Dec 1, 2026')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('adds the one the device made', async () => {
    render(<PasskeyList passkeys={[]} removal={REMOVAL} />)
    await userEvent.setup().click(button('Add a passkey'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Passkey added.'))
    expect(makePasskey).toHaveBeenCalledWith(options)
    expect(addPasskey).toHaveBeenCalledWith({ id: 'a' })
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('shows the first recovery codes until the person says they are saved', async () => {
    const user = userEvent.setup()
    vi.mocked(addPasskey).mockResolvedValue({ recoveryCodes: CODES })
    render(<PasskeyList passkeys={[]} removal={REMOVAL} />)
    await user.click(button('Add a passkey'))
    const list = await screen.findByRole('list', { name: 'Recovery codes' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(CODES)
    // Someone who signs in another way than Google reads this too.
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
      /^If you lose your device, sign in and use one of these instead of your passkey or app\./,
    )
    // A second Enter must not close them unread.
    expect(button('Copy codes')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    await user.click(button('I saved them'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(markCodesSaved).toHaveBeenCalledExactlyOnceWith(CODES[0])
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(button('Add a passkey')).toHaveFocus())
  })

  it('goes to confirm who this is when the server wants that first', async () => {
    vi.mocked(startAddingPasskey).mockResolvedValue(CONFIRM)
    render(<PasskeyList passkeys={[]} removal={REMOVAL} />)
    await userEvent.setup().click(button('Add a passkey'))
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(CONFIRM.confirm))
    expect(makePasskey).not.toHaveBeenCalled()
  })

  it('says why when the device makes none', async () => {
    vi.mocked(makePasskey).mockResolvedValue({ error: 'Not today.' })
    render(<PasskeyList passkeys={[]} removal={REMOVAL} />)
    await userEvent.setup().click(button('Add a passkey'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not today.'))
    expect(addPasskey).not.toHaveBeenCalled()
  })

  it('says something of its own when the call fails, unless a notice already did', async () => {
    const user = userEvent.setup()
    vi.mocked(startAddingPasskey).mockRejectedValue(new Error('internal detail'))
    render(<PasskeyList passkeys={[]} removal={REMOVAL} />)
    vi.mocked(noticeActionError).mockReturnValueOnce(true)
    await user.click(button('Add a passkey'))
    await waitFor(() => expect(noticeActionError).toHaveBeenCalledOnce())
    expect(toast.error).not.toHaveBeenCalled()
    await user.click(button('Add a passkey'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Something went wrong. Try again.'),
    )
  })

  it('removes one, after saying what that means', async () => {
    vi.mocked(deletePasskey).mockResolvedValue({ removed: true })
    render(<PasskeyList passkeys={[PASSKEY]} removal={REMOVAL} />)
    await pressAndConfirm('Remove passkey Chrome on Mac', REMOVAL)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Passkey removed.'))
    expect(deletePasskey).toHaveBeenCalledExactlyOnceWith('p1')
  })
})

describe('AuthenticatorSetup', () => {
  const LINK = 'otpauth://totp/Cybond?secret=ABCDEFGHIJ'
  const setup = { secret: 'ABCDEFGHIJ', link: LINK, qr: { size: 21, path: 'M0 0h1v1h-1z' } }
  const FIELD = 'Code from the app'

  beforeEach(() => {
    vi.mocked(startAddingAuthenticator).mockResolvedValue(setup)
  })

  async function open(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup()
    render(<AuthenticatorSetup detail={null} removal={REMOVAL} />)
    await user.click(button('Set up an app'))
    await screen.findByRole('dialog')
    return user
  }

  it('shows the key to scan or type, with room around the code', async () => {
    await open()
    const image = screen.getByRole('img', { name: 'QR code for your authenticator app' })
    expect(image).toHaveAttribute('viewBox', '-4 -4 29 29')
    expect(image.querySelector('path')).toHaveAttribute('d', setup.qr.path)
    expect(screen.getByText('ABCD EFGH IJ')).toBeInTheDocument()
    expect(await axe(screen.getByRole('dialog'))).toHaveNoViolations()
  })

  it('turns on once a code from the app works', async () => {
    vi.mocked(addAuthenticator)
      .mockResolvedValueOnce({ error: 'Wrong code.' })
      .mockResolvedValueOnce({ recoveryCodes: CODES })
    const user = await open()
    await user.type(screen.getByLabelText(FIELD), '000000{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong code.')
    expect(screen.getByLabelText(FIELD)).toHaveAccessibleDescription('Wrong code.')
    expect(toast.error).not.toHaveBeenCalled()
    await user.clear(screen.getByLabelText(FIELD))
    await user.type(screen.getByLabelText(FIELD), '123456')
    await user.click(button('Turn on'))
    expect(await screen.findByRole('list', { name: 'Recovery codes' })).toBeInTheDocument()
    expect(addAuthenticator).toHaveBeenLastCalledWith('123456')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    await user.click(button('I saved them'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('hands the key over without a camera, and stays through a press outside', async () => {
    const user = await open()
    expect(screen.getByRole('link', { name: 'Open in your app' })).toHaveAttribute('href', LINK)
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce()
    await user.click(button('Copy key'))
    expect(writeText).toHaveBeenCalledWith(setup.secret)
    expect(toast.success).toHaveBeenCalledWith('Key copied.')
    writeText.mockRejectedValueOnce(new Error('refused'))
    await user.click(button('Copy key'))
    expect(toast.error).toHaveBeenCalledWith('Could not copy. Type the key in instead.')
    fireEvent.pointerDown(document.body)
    fireEvent.click(document.body)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('can be left without turning anything on', async () => {
    const user = await open()
    await user.click(button('Cancel'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.click(button('Set up an app'))
    await screen.findByRole('dialog')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(addAuthenticator).not.toHaveBeenCalled()
  })

  it('moves to another app, or goes', async () => {
    vi.mocked(deleteAuthenticator).mockResolvedValue({ removed: true })
    const { container } = render(<AuthenticatorSetup detail="Set up Dec 1" removal={REMOVAL} />)
    expect(screen.getByText('Set up Dec 1')).toBeInTheDocument()
    expect(button('Move to another app')).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
    await pressAndConfirm('Remove authenticator app', REMOVAL)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Authenticator app removed.'))
  })
})

describe('GoogleSignIn', () => {
  const props = { linked: false, held: null, email: 'ada@example.test', notice: null }
  const UNLINK_SAYS =
    'You can no longer sign in with Google. You can sign in with a code sent to ada@example.test. Devices signed in now stay signed in, and a connected calendar stays connected.'

  /** Next's own boundary is what takes a redirect in the app. */
  class Boundary extends Component<
    { readonly children: ReactNode; readonly onError: (error: unknown) => void },
    { readonly failed: boolean }
  > {
    override state = { failed: false }
    static getDerivedStateFromError = (): { failed: boolean } => ({ failed: true })
    override componentDidCatch(error: unknown): void {
      this.props.onError(error)
    }
    override render(): ReactNode {
      return this.state.failed ? null : this.props.children
    }
  }

  it('hands the trip to Google over to Next, and calls it no failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(linkGoogle).mockImplementation(async () => redirect('https://google.example.test/'))
    const onError = vi.fn()
    const { container } = render(
      <Boundary onError={onError}>
        <GoogleSignIn {...props} />
      </Boundary>,
    )
    expect(screen.getByText('Google is not linked.')).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
    await userEvent.setup().click(button('Link Google'))
    await waitFor(() => expect(onError).toHaveBeenCalledOnce())
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ message: 'NEXT_REDIRECT' })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('asks for a recent proof, or says why it cannot link', async () => {
    const user = userEvent.setup()
    vi.mocked(linkGoogle).mockResolvedValueOnce({ error: 'You already sign in with Google.' })
    render(<GoogleSignIn {...props} />)
    await user.click(button('Link Google'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('You already sign in with Google.'),
    )
    vi.mocked(linkGoogle).mockResolvedValueOnce(CONFIRM)
    await user.click(button('Link Google'))
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(CONFIRM.confirm))
  })

  it('unlinks after saying what signs in instead, and moves focus to Link Google', async () => {
    const answer = Promise.withResolvers<{ readonly unlinked: true }>()
    vi.mocked(unlinkGoogle).mockReturnValue(answer.promise)
    const { container, rerender } = render(<GoogleSignIn {...props} linked />)
    expect(screen.getByText('Google is linked.')).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
    await pressAndConfirm('Unlink Google', UNLINK_SAYS)
    await waitFor(() => expect(document.body).toHaveFocus())
    rerender(<GoogleSignIn {...props} />)
    answer.resolve({ unlinked: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Google unlinked.'))
    await waitFor(() => expect(button('Link Google')).toHaveFocus())
    expect(replace).not.toHaveBeenCalled()
  })

  it.each([
    ['calendar', 'You cannot unlink it now. Disconnect Google Calendar first.'],
    ['email', /^You cannot unlink it now\. You need Google to sign in\./],
  ] as const)('gives the reason and no button while %s holds it', async (held, says) => {
    const { container } = render(<GoogleSignIn {...props} linked held={held} />)
    expect(screen.getByText(says)).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('shows why a link was refused until Google is unlinked', async () => {
    vi.mocked(unlinkGoogle).mockResolvedValue({ unlinked: true })
    const { container } = render(<GoogleSignIn {...props} linked notice="Not linked." />)
    expect(screen.getByRole('alert')).toHaveTextContent('Not linked.')
    expect(await axe(container)).toHaveNoViolations()
    await pressAndConfirm('Unlink Google', UNLINK_SAYS)
    await waitFor(() =>
      expect(replace).toHaveBeenCalledExactlyOnceWith('/settings/security', { scroll: false }),
    )
  })
})

describe('RecoveryCodes', () => {
  it('says how many are left', () => {
    const { rerender } = render(<RecoveryCodes left={1} saved />)
    expect(screen.getByText('1 code left')).toBeInTheDocument()
    expect(screen.getByText('You are running out. Make new ones.')).toBeInTheDocument()
    rerender(<RecoveryCodes left={0} saved />)
    expect(screen.getByText('0 codes left')).toBeInTheDocument()
    expect(screen.getByText(/you will have no way in/)).toBeInTheDocument()
  })

  it('warns while the codes were never said to be saved, and is quiet otherwise', () => {
    const { rerender } = render(<RecoveryCodes left={10} saved={false} />)
    expect(screen.getByText(/You have not saved your recovery codes/)).toBeInTheDocument()
    rerender(<RecoveryCodes left={10} saved />)
    expect(screen.queryByText(/Make new ones/)).not.toBeInTheDocument()
  })

  it.each([
    ['they were replaced', () => Promise.resolve({ saved: false }), /These codes were replaced/],
    ['it is refused', () => Promise.resolve({ error: 'Too many requests' }), 'Too many requests'],
  ])('closes and says so when %s', async (_name, answer, says) => {
    vi.mocked(makeRecoveryCodes).mockResolvedValue({ recoveryCodes: CODES })
    vi.mocked(markCodesSaved).mockImplementation(answer)
    render(<RecoveryCodes left={3} saved />)
    await pressAndConfirm('Make new codes', 'The codes you have now stop working.')
    await userEvent.setup().click(await screen.findByRole('button', { name: 'I saved them' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(toast.error).toHaveBeenCalledWith(
      typeof says === 'string' ? says : expect.stringMatching(says),
    )
  })

  it('asks before the page goes while they show, and closes even when the call fails', async () => {
    const leave = (): boolean =>
      window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    vi.mocked(makeRecoveryCodes).mockResolvedValue({ recoveryCodes: CODES })
    vi.mocked(markCodesSaved).mockRejectedValue(new Error('offline'))
    render(<RecoveryCodes left={3} saved />)
    await pressAndConfirm('Make new codes', 'The codes you have now stop working.')
    const done = await screen.findByRole('button', { name: 'I saved them' })
    expect(leave()).toBe(false)
    await userEvent.setup().click(done)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(noticeActionError).toHaveBeenCalledOnce()
    expect(leave()).toBe(true)
  })

  it('makes new ones, which can be copied', async () => {
    const user = userEvent.setup()
    vi.mocked(makeRecoveryCodes).mockResolvedValue({ recoveryCodes: CODES })
    render(<RecoveryCodes left={3} saved />)
    await pressAndConfirm('Make new codes', 'The codes you have now stop working.')
    const dialog = await screen.findByRole('alertdialog', { name: 'Save your recovery codes' })
    expect(await axe(dialog)).toHaveNoViolations()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce()
    await user.click(button('Copy codes'))
    expect(writeText).toHaveBeenCalledWith('AAAA-BBBB\nCCCC-DDDD')
    expect(toast.success).toHaveBeenCalledWith('Recovery codes copied.')
    writeText.mockRejectedValueOnce(new Error('refused'))
    await user.click(button('Copy codes'))
    expect(toast.error).toHaveBeenCalledWith('Could not copy. Write the codes down instead.')
    await user.click(button('I saved them'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })
})

describe('DeviceList', () => {
  const devices = [
    { id: 's1', name: 'Chrome on Mac', detail: 'Signed in Dec 2', current: true },
    { id: 's2', name: 'Safari on iPhone', detail: 'Signed in Dec 1', current: false },
  ]

  it('signs out any device but the one in hand', async () => {
    vi.mocked(endDevice).mockResolvedValue({ ended: true })
    const { container } = render(<DeviceList devices={devices} />)
    expect(await axe(container)).toHaveNoViolations()
    const [here] = screen.getAllByRole('listitem')
    expect(here).toHaveTextContent('This device · Signed in Dec 2')
    expect(within(here!).queryByRole('button')).not.toBeInTheDocument()
    await userEvent.setup().click(button('Sign out Safari on iPhone, Signed in Dec 1'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Signed out.'))
    expect(endDevice).toHaveBeenCalledExactlyOnceWith('s2')
  })

  it('signs out everywhere, after asking', async () => {
    render(<DeviceList devices={devices} />)
    await pressAndConfirm(
      'Sign out everywhere',
      'Every device is signed out, this one too. Your calendars and apps stay connected.',
    )
    await waitFor(() => expect(endEveryDevice).toHaveBeenCalledOnce())
  })
})
