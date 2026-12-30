import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

const { mockDelete, mockSignOut, mockDropPush, mockToastError } = vi.hoisted(() => ({
  mockDelete: vi.fn(),
  mockSignOut: vi.fn(),
  mockDropPush: vi.fn(),
  mockToastError: vi.fn(),
}))
vi.mock('@/server/actions/account', () => ({ deleteMyAccount: mockDelete }))
vi.mock('next-auth/react', () => ({ signOut: mockSignOut }))
vi.mock('@/hooks/use-push-subscription', () => ({ dropDeviceSubscription: mockDropPush }))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: mockToastError },
}))

import { DeleteAccountSection } from '@/app/(app)/settings/delete-account-section'

type Props = React.ComponentProps<typeof DeleteAccountSection>

const GOES =
  'This deletes your profile, calendar, check-ins, goals, friends, chats with Cy and connected apps. You will be signed out on every device. You cannot undo this.'
const DEALS =
  'If you got free tokens from a deal, we keep a code made from your email, to stop the same email from getting that deal or a second sign-up deal. We delete it after 12 months, or when the deal ends if that is later. It does not contain your email.'
const SUBSCRIPTION = 'Your subscription ends now.'
const ANY_SUBSCRIPTION = 'Any subscription you still have ends now.'
const NO_REFUND = "There's no automatic refund."
const GOOGLE_STAYS = 'Events in your Google Calendar stay there.'
const mockAssign = vi.fn()

function renderSection(props: Partial<Props> = {}): ReturnType<typeof render> {
  return render(
    <DeleteAccountSection
      username="ada_1"
      subscription="none"
      credits={0}
      googleCalendarLinked={false}
      {...props}
    />,
  )
}

async function openDialog(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: 'Delete account' }))
  return screen.findByRole('alertdialog', { name: 'Delete your account?' })
}

/** Opens the dialog, types the username and presses the button. */
async function confirm(typed = 'ada_1'): Promise<HTMLElement> {
  const dialog = await openDialog()
  await userEvent.type(within(dialog).getByRole('textbox'), typed)
  await userEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }))
  return dialog
}

beforeEach(() => {
  vi.clearAllMocks()
  mockDelete.mockResolvedValue({ status: 'deleted' })
  mockSignOut.mockResolvedValue({ url: '/login' })
  mockDropPush.mockResolvedValue(undefined)
  vi.spyOn(window.location, 'assign').mockImplementation(mockAssign)
})

describe('the row', () => {
  it('says the account and what is in it go', () => {
    renderSection()
    expect(screen.getByText('Delete your account and what is in it')).toBeInTheDocument()
  })
})

describe('what the dialog says', () => {
  it('names what goes and what is kept, and no money or Google to someone with neither', async () => {
    renderSection()
    const dialog = await openDialog()
    // Exact: nothing of a subscription, a balance, a refund or Google.
    expect(dialog).toHaveAccessibleDescription(`${GOES} ${DEALS}`)
    expect(dialog).not.toHaveTextContent(/subscription|unused|credit|refund|Google|@/)
  })

  it.each<[Partial<Props>, string]>([
    [{ subscription: 'active' }, SUBSCRIPTION],
    [
      { subscription: 'active', credits: 1200 },
      `${SUBSCRIPTION} Your 1,200 unused tokens are lost.`,
    ],
    [{ credits: 1 }, 'Your 1 unused token is lost.'],
    // A payment that failed, or a plan that ended: a customer, and no paid plan.
    [{ subscription: 'possible' }, ANY_SUBSCRIPTION],
    [
      { subscription: 'possible', credits: 5 },
      `${ANY_SUBSCRIPTION} Your 5 unused tokens are lost.`,
    ],
  ])('says what money is involved for %j', async (props, text) => {
    renderSection(props)
    const dialog = await openDialog()
    expect(dialog).toHaveAccessibleDescription(`${GOES} ${DEALS} ${text} ${NO_REFUND}`)
    expect(within(dialog).queryByRole('link')).toBeNull()
  })

  it('says that events in a linked Google Calendar stay there', async () => {
    renderSection({ googleCalendarLinked: true, credits: 2 })
    expect(await openDialog()).toHaveAccessibleDescription(
      `${GOES} ${DEALS} ${GOOGLE_STAYS} Your 2 unused tokens are lost. ${NO_REFUND}`,
    )
  })

  it('says nothing of a balance below zero', async () => {
    renderSection({ credits: -3 })
    expect(await openDialog()).toHaveAccessibleDescription(`${GOES} ${DEALS}`)
  })

  it('has no accessibility violations, closed and open', async () => {
    const { container } = renderSection({
      subscription: 'active',
      credits: 5,
      googleCalendarLinked: true,
    })
    expect(await axe(container)).toHaveNoViolations()
    expect(await axe(await openDialog())).toHaveNoViolations()
  })
})

describe('confirming', () => {
  it('needs the username typed, and takes capitals and spaces around it', async () => {
    renderSection()
    const dialog = await openDialog()
    const button = within(dialog).getByRole('button', { name: 'Delete account' })
    const input = within(dialog).getByRole('textbox', { name: 'Type ada_1 to confirm' })
    expect(button).toBeDisabled()
    await userEvent.type(input, 'ada_')
    expect(button).toBeDisabled()
    fireEvent.submit(input)
    expect(mockDelete).not.toHaveBeenCalled()
    await userEvent.clear(input)
    await userEvent.type(input, ' Ada_1 ')
    expect(button).toBeEnabled()
  })

  it('asks for the word "delete" from someone without a username', async () => {
    renderSection({ username: null })
    const dialog = await openDialog()
    const input = within(dialog).getByRole('textbox', { name: 'Type delete to confirm' })
    await userEvent.type(input, 'delete{Enter}')
    expect(mockDelete).toHaveBeenCalledWith('delete')
  })

  it('forgets the typed text when it is closed', async () => {
    renderSection()
    const dialog = await openDialog()
    await userEvent.type(within(dialog).getByRole('textbox'), 'ada_1')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(within(await openDialog()).getByRole('textbox')).toHaveValue('')
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('runs once, stays open and keeps focus while it is under way', async () => {
    mockDelete.mockReturnValue(new Promise(() => undefined))
    renderSection()
    const dialog = await confirm()
    const button = await within(dialog).findByRole('button', { name: 'Deleting…' })
    expect(button).toHaveFocus()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      'Deleting your account. This can take a minute.',
    )
    expect(within(dialog).getByRole('textbox')).toHaveAttribute('readonly')
    await userEvent.click(button)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(mockDelete).toHaveBeenCalledOnce()
  })
})

describe('once the account is gone', () => {
  it('drops this device from push, signs out and goes to the confirmation', async () => {
    renderSection()
    await confirm()
    await waitFor(() => expect(mockAssign).toHaveBeenCalledWith('/login?account=deleted'))
    expect(mockAssign).toHaveBeenCalledOnce()
    expect(mockDropPush).toHaveBeenCalledOnce()
    expect(mockSignOut).toHaveBeenCalledWith({ redirect: false })
    expect(screen.getByRole('button', { name: 'Deleting…' })).toBeInTheDocument()
  })

  it('goes there even when signing out fails', async () => {
    mockSignOut.mockRejectedValue(new Error('offline'))
    renderSection()
    await confirm()
    await waitFor(() => expect(mockAssign).toHaveBeenCalledOnce())
  })

  it('does not wait for a browser that never answers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockDropPush.mockReturnValue(new Promise(() => undefined))
      renderSection()
      await confirm()
      await waitFor(() => expect(mockSignOut).toHaveBeenCalled())
      expect(mockAssign).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(3000)
      expect(mockAssign).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a notice first when there is one', async () => {
    mockDelete.mockResolvedValue({ status: 'deleted', notice: 'One more thing to do.' })
    renderSection()
    await confirm()
    const done = await screen.findByRole('alertdialog', { name: 'Your account is deleted' })
    expect(done).toHaveAccessibleDescription('One more thing to do.')
    expect(mockAssign).not.toHaveBeenCalled()
    const button = within(done).getByRole('button', { name: 'OK' })
    await waitFor(() => expect(button).toHaveFocus())
    await userEvent.click(button)
    await waitFor(() => expect(mockAssign).toHaveBeenCalledWith('/login?account=deleted'))
  })

  it('leaves from the notice with Escape too', async () => {
    mockDelete.mockResolvedValue({ status: 'deleted', notice: 'One more thing to do.' })
    renderSection()
    await confirm()
    await screen.findByRole('alertdialog', { name: 'Your account is deleted' })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(mockAssign).toHaveBeenCalledOnce())
  })
})

describe('when it did not work', () => {
  it.each([
    [{ status: 'mismatch' }, 'That is not your current username. Reload the page and try again.'],
    [
      { status: 'billing_failed', ended: 'none' },
      'We could not check your billing, so nothing was deleted. Try again.',
    ],
    [
      { status: 'billing_failed', ended: 'some' },
      'Your account is still here. A subscription has ended, but we could not check the rest of your billing. Try again.',
    ],
    [
      { status: 'billing_failed', ended: 'unsure' },
      'Your account is still here. Your subscription may have ended, but we could not check. Try again.',
    ],
    [
      { status: 'not_deleted', subscriptionEnded: true },
      'Your subscription has ended, but your account could not be deleted. It is still here. Try again.',
    ],
    [
      { status: 'not_deleted', subscriptionEnded: false },
      'Your account could not be deleted. It is still here. Try again.',
    ],
    [{ error: 'Too many requests' }, 'Too many tries. Wait a minute, then try again.'],
    [{ error: 'Unauthorized' }, 'You are signed out. Sign in and try again.'],
    [{ error: 'Invalid input' }, 'Your account could not be deleted. It is still here. Try again.'],
  ])('says so for %j, and can be tried again', async (answer, message) => {
    mockDelete.mockResolvedValueOnce(answer)
    renderSection()
    const dialog = await confirm()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(message)
    expect(mockAssign).not.toHaveBeenCalled()
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(mockDropPush).not.toHaveBeenCalled()

    const button = within(dialog).getByRole('button', { name: 'Delete account' })
    expect(button).toHaveFocus()
    await userEvent.click(button)
    await waitFor(() => expect(mockAssign).toHaveBeenCalledOnce())
    expect(mockDelete).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['active', { status: 'not_deleted', subscriptionEnded: true }],
    ['active', { status: 'billing_failed', ended: 'some' }],
    ['possible', { status: 'not_deleted', subscriptionEnded: true }],
  ] as const)('stops saying that a subscription (%s) ends now after %j', async (held, answer) => {
    mockDelete.mockResolvedValueOnce(answer)
    renderSection({ subscription: held })
    const dialog = await confirm()
    await within(dialog).findByRole('alert')
    expect(dialog).not.toHaveTextContent(/ends now/)
    expect(dialog).toHaveTextContent(NO_REFUND)
  })

  it('says it cannot tell when the answer was lost', async () => {
    mockDelete.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderSection()
    const dialog = await confirm()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'We lost the connection and cannot tell if your account was deleted. Reload the page to check.',
    )
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('closes when the session was over, so the notice can be pressed', async () => {
    mockDelete.mockRejectedValueOnce(new Error(SIGNED_OUT_ACTION_MESSAGE))
    renderSection()
    const dialog = await confirm()
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(SIGNED_OUT_NOTICE, expect.anything()),
    )
    expect(within(dialog).queryByRole('alert')).toBeNull()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('takes an error away on the next try', async () => {
    mockDelete.mockResolvedValueOnce({ status: 'billing_failed', ended: 'none' })
    renderSection()
    const dialog = await confirm()
    await within(dialog).findByRole('alert')
    mockDelete.mockReturnValue(new Promise(() => undefined))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }))
    await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull())
  })
})

/** The buttons as the server sends them, before any script has run. */
function served(element: React.JSX.Element): HTMLButtonElement[] {
  const container = document.createElement('div')
  container.innerHTML = renderToString(element)
  return [...container.querySelectorAll('button')]
}

describe('DeleteAccountSection before the page is running', () => {
  it('holds its button', () => {
    const [button] = served(
      <DeleteAccountSection
        username="ada_1"
        subscription="none"
        credits={0}
        googleCalendarLinked={false}
      />,
    )

    expect(button).toHaveAttribute('aria-disabled', 'true')
  })

  it('releases it once running', () => {
    renderSection()

    expect(screen.getByRole('button', { name: 'Delete account' })).not.toHaveAttribute(
      'aria-disabled',
    )
  })
})
