import * as React from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'

// The consent screen (cybond-specs#37, design note §5). The copy below is the
// owner-accepted §5 text. The page passes only validated, cleaned values; the
// screen calls the decide action and navigates to the URL it answers.

const { mockDecide } = vi.hoisted(() => ({ mockDecide: vi.fn() }))
vi.mock('@/server/actions/oauth-consent', () => ({ decideAuthorization: mockDecide }))
vi.mock('@/server/actions/push-subscriptions', () => ({ unsubscribeFromPush: vi.fn() }))
const authSignOut = vi.hoisted(() => vi.fn())
vi.mock('next-auth/react', () => ({ signOut: authSignOut }))
const toastErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock, dismiss: vi.fn() },
}))

import { ConsentScreen, type ConsentScreenProps } from './consent-screen'

const SWITCH_NAME = 'Not you? Use another account'
const SWITCH_PATH = '/login?account=choose&callbackUrl=%2Foauth%2Fauthorize%3Fstate%3Dst-1'
const switchAccount = vi.fn()

const PROPS: ConsentScreenProps = {
  clientName: 'Claude',
  firstParty: false,
  redirectHost: 'claude.ai',
  runsLocally: false,
  scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
  planActive: true,
  nonce: 'nonce-1',
  signedInAs: '@maya_4821',
  switchAccount,
  switchAccountPath: SWITCH_PATH,
}

let assign: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
  mockDecide.mockResolvedValue({ redirectTo: 'https://claude.ai/cb?code=c&iss=x' })
})

afterEach(() => {
  assign.mockRestore()
})

function renderScreen(overrides: Partial<ConsentScreenProps> = {}) {
  return render(<ConsentScreen {...PROPS} {...overrides} />)
}

interface BoundaryState {
  readonly caught: boolean
}

// Stands in for the route's error boundary, which replaces the whole page.
class Boundary extends React.Component<React.PropsWithChildren, BoundaryState> {
  override state: BoundaryState = { caught: false }

  static getDerivedStateFromError(): BoundaryState {
    return { caught: true }
  }

  override render(): React.ReactNode {
    return this.state.caught ? <p>Page replaced</p> : this.props.children
  }
}

describe('ConsentScreen copy (§5)', () => {
  it('asks to connect the named app and names where it sends the person back', () => {
    renderScreen()
    // The text, not the accessible name: happy-dom spaces out <bdi>. e2e reads the name.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Connect “Claude” to Cybond?',
    )
    const access = screen.getByText(/will be able to use your Cybond account/)
    expect(access.textContent).toMatch(
      /^“Claude” will be able to use your Cybond account while you're signed in to it there\./,
    )
    expect(screen.getByText('claude.ai')).toBeInTheDocument()
  })

  it('warns that Cybond has not checked who made the app (phishing names)', () => {
    renderScreen()
    expect(
      screen.getByText(
        "Cybond hasn't checked who made this app. Only continue if you started this from an app you trust.",
      ),
    ).toBeInTheDocument()
  })

  it('says a loopback-only app runs on the person’s own computer', () => {
    renderScreen({ runsLocally: true, redirectHost: '127.0.0.1:33418' })
    expect(screen.getByText('This app runs on your own computer.')).toBeInTheDocument()
  })

  it('does not say so for a remote app', () => {
    renderScreen()
    expect(screen.queryByText('This app runs on your own computer.')).not.toBeInTheDocument()
  })

  it('renders a hostile name as text, never as markup', () => {
    const { container } = renderScreen({ clientName: '<img src=x onerror=alert(1)>' })
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Connect “<img src=x onerror=alert(1)>” to Cybond?',
    )
  })

  it('sets a name that imitates the account line apart, quoted and isolated', () => {
    const clientName = 'X to Cybond? Signed in as @boss_1234'
    renderScreen({ clientName })
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading.textContent).toBe(`Connect “${clientName}” to Cybond?`)
    expect(heading.querySelector('bdi')?.textContent).toBe(clientName)
    const access = screen.getByText(/will be able to use your Cybond account/)
    expect(access.textContent).toContain(`“${clientName}” will be able to`)
    expect(access.querySelector('bdi')?.textContent).toBe(clientName)
  })

  it('lists the three permissions with read ticked and locked', () => {
    renderScreen()
    const group = screen.getByRole('group', { name: 'It will be able to:' })
    const read = within(group).getByRole('checkbox', { name: 'See your calendar.' })
    const write = within(group).getByRole('checkbox', { name: 'Change your calendar.' })
    const checkins = within(group).getByRole('checkbox', {
      name: 'Log check-ins and day ratings.',
    })
    expect(read).toBeChecked()
    expect(read).toBeDisabled()
    expect(write).toBeChecked()
    expect(write).toBeEnabled()
    expect(checkins).toBeChecked()
    expect(read).toHaveAccessibleDescription(
      'Your events (including private ones), habits and series.',
    )
    expect(write).toHaveAccessibleDescription(
      'Add, move and delete events. It can never change or delete a fixed event.',
    )
    expect(checkins).toHaveAccessibleDescription(
      'Say whether you did an event, and rate your days. It can also see your day ratings.',
    )
  })

  it('offers only the permissions the app asked for', () => {
    renderScreen({ scopes: ['cybond.read', 'cybond.checkins'] })
    expect(screen.queryByRole('checkbox', { name: 'Change your calendar.' })).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Log check-ins and day ratings.' })).toBeChecked()
  })

  it('says what it will never do and where to disconnect', () => {
    renderScreen()
    expect(
      screen.getByText(
        'see your friends or their events, see your email or payment details, use your Cy tokens, or change your sharing settings.',
        { exact: false },
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText('You can disconnect it any time in Settings → Connected apps.'),
    ).toBeInTheDocument()
  })
})

describe('ConsentScreen decisions', () => {
  it('Allow sends the ticked scopes and the nonce, then navigates to the answer', async () => {
    renderScreen()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(mockDecide).toHaveBeenCalledWith({
        decision: 'allow',
        nonce: 'nonce-1',
        scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
      }),
    )
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://claude.ai/cb?code=c&iss=x'))
  })

  it('Allow keeps a permission the person unticked and then ticked again', async () => {
    const user = userEvent.setup()
    renderScreen()
    const write = screen.getByRole('checkbox', { name: 'Change your calendar.' })
    await user.click(write)
    expect(write).not.toBeChecked()
    await user.click(write)
    expect(write).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(mockDecide).toHaveBeenCalledWith({
        decision: 'allow',
        nonce: 'nonce-1',
        scopes: expect.arrayContaining(['cybond.read', 'cybond.checkins']),
      }),
    )
    expect(mockDecide.mock.calls.at(-1)?.[0].scopes).toHaveLength(3)
  })

  it('Allow leaves out a permission the person unticked', async () => {
    const user = userEvent.setup()
    renderScreen()
    await user.click(screen.getByRole('checkbox', { name: 'Change your calendar.' }))
    await user.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(mockDecide).toHaveBeenCalledWith({
        decision: 'allow',
        nonce: 'nonce-1',
        scopes: ['cybond.read', 'cybond.checkins'],
      }),
    )
  })

  it('Deny sends deny and navigates back to the app', async () => {
    mockDecide.mockResolvedValue({ redirectTo: 'https://claude.ai/cb?error=access_denied' })
    renderScreen()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() =>
      expect(mockDecide).toHaveBeenCalledWith({ decision: 'deny', nonce: 'nonce-1', scopes: [] }),
    )
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://claude.ai/cb?error=access_denied'),
    )
  })

  it('shows a refusal as an alert and stays on the page', async () => {
    mockDecide.mockResolvedValue({ error: 'Too many requests' })
    renderScreen()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests')
    expect(assign).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled())
  })

  it('shows only the update notice and stays on the page when an older build decides', async () => {
    mockDecide.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    renderScreen()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toastErrorMock).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(assign).not.toHaveBeenCalled()
  })

  // The consent flow keeps its own handling of an ended session: the decision
  // throws to the route's boundary, as it did before the update notice (#49).
  it('lets an ended session throw to the route boundary, with no toast', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockDecide.mockRejectedValue(new Error('Unauthorized'))
    render(
      <Boundary>
        <ConsentScreen {...PROPS} />
      </Boundary>,
    )
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }))
    expect(await screen.findByText('Page replaced')).toBeInTheDocument()
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
    error.mockRestore()
  })
})

describe('ConsentScreen for Cybond’s own extension (#841)', () => {
  const EXTENSION: Partial<ConsentScreenProps> = {
    clientName: 'Cybond Site Blocker',
    firstParty: true,
    redirectHost: 'abc.chromiumapp.org',
    scopes: ['blocker:read'],
  }

  it('says it is Cybond’s own extension, not an unchecked app', () => {
    renderScreen(EXTENSION)
    expect(screen.getByText(/made by Cybond/)).toBeInTheDocument()
    expect(screen.queryByText(/hasn.t checked who made this app/)).not.toBeInTheDocument()
    expect(screen.queryByText(/able to use your Cybond account/)).not.toBeInTheDocument()
  })

  it('lists the one thing it can read, ticked and locked', () => {
    renderScreen(EXTENSION)
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes).toHaveLength(1)
    expect(boxes[0]).toBeChecked()
    expect(boxes[0]).toBeDisabled()
    expect(boxes[0]).toHaveAccessibleName('See your site blocking list.')
    expect(boxes[0]).toHaveAccessibleDescription(
      /the sites you block and the start, end and title of the events that unblock them/i,
    )
  })

  it('says it changes nothing and never tells Cybond what was visited', () => {
    renderScreen(EXTENSION)
    const never = screen.getByText('It will never:').closest('p')
    expect(never).toHaveTextContent(/see any other event, change your calendar/)
    expect(never).toHaveTextContent(/tell Cybond which sites you visit/)
    expect(screen.getByText(/Settings → Connected apps/)).toBeInTheDocument()
  })

  it('Allow sends its one permission', async () => {
    renderScreen(EXTENSION)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }))
    expect(mockDecide).toHaveBeenCalledWith({
      decision: 'allow',
      nonce: 'nonce-1',
      scopes: ['blocker:read'],
    })
  })

  it('has no axe violations', async () => {
    const { container } = renderScreen(EXTENSION)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('ConsentScreen for Cybond’s own phone app', () => {
  const PHONE_APP: Partial<ConsentScreenProps> = {
    clientName: 'Cybond phone app',
    firstParty: true,
    redirectHost: 'dev.crawfordyoung.cybond',
    scopes: ['app:use'],
  }

  it('names the app plainly and says to go on only when the person started it', () => {
    renderScreen(PHONE_APP)
    expect(
      screen.getByRole('heading', { level: 1, name: 'Sign in to the Cybond phone app?' }),
    ).toBeInTheDocument()
    expect(screen.getByText(/Cybond's own app for your phone/)).toHaveTextContent(
      /Only continue if you just chose to sign in from the app/,
    )
    expect(screen.queryByText(/browser extension|hasn.t checked who made/)).not.toBeInTheDocument()
  })

  it('lists what it can do, ticked and locked, and what it never does', () => {
    renderScreen(PHONE_APP)
    const box = screen.getByRole('checkbox', { name: 'Use your calendar, check-ins and friends.' })
    expect(box).toBeChecked()
    expect(box).toBeDisabled()
    expect(box).toHaveAccessibleDescription(/including private ones/)
    const never = screen.getByText('It will never:').closest('p')
    expect(document.body).toHaveTextContent(
      'Talk with Cy and read your chats with it, which uses your Cy tokens.',
    )
    expect(document.body).not.toHaveTextContent('use your Cy tokens')
    expect(never).toHaveTextContent(/see your email.*change your sharing settings/)
  })

  it('says it can use friends, and never promises not to', () => {
    renderScreen(PHONE_APP)
    expect(
      screen.getByText(/See your friends and what they share with you, answer friend requests/),
    ).toBeInTheDocument()
    expect(screen.getByText('It will never:').closest('p')).not.toHaveTextContent(/friend/i)
  })

  it('has no axe violations', async () => {
    const { container } = renderScreen(PHONE_APP)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('ConsentScreen: whose account', () => {
  const never = new Promise<never>(() => {})
  const switchButton = (): HTMLElement => screen.getByRole('button', { name: SWITCH_NAME })

  beforeEach(() => {
    switchAccount.mockReset().mockReturnValue(never)
    authSignOut.mockReset()
  })

  it.each<[string, Partial<ConsentScreenProps>]>([
    ['another app', {}],
    ['an app of Cybond’s own', { firstParty: true, scopes: ['app:use'] }],
    ['a person with no plan', { planActive: false }],
  ])('names the account and offers another: %s', (_name, overrides) => {
    renderScreen(overrides)
    expect(screen.getByText('@maya_4821').closest('p')).toHaveTextContent(
      /^Signed in as @maya_4821$/,
    )
    expect(switchButton()).toBeEnabled()
  })

  it('shows an odd name as text, never as markup', () => {
    const { container } = renderScreen({ signedInAs: '"<img src=x>"@example.test' })
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('"<img src=x>"@example.test')).toBeInTheDocument()
  })

  it('signs this browser out, decides nothing and holds Allow and Deny meanwhile', async () => {
    renderScreen()
    await userEvent.setup().click(switchButton())
    expect(switchAccount).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled()
    expect(mockDecide).not.toHaveBeenCalled()
  })

  it('comes back to this request when only the direct sign-out works', async () => {
    switchAccount.mockRejectedValue(new TypeError('Failed to fetch'))
    authSignOut.mockResolvedValue({ url: 'https://app.example.com/login' })
    renderScreen()
    await userEvent.setup().click(switchButton())
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(SWITCH_PATH))
  })

  it('gives Allow and Deny back when the sign-out failed', async () => {
    switchAccount.mockRejectedValue(new TypeError('Failed to fetch'))
    authSignOut.mockRejectedValue(new TypeError('Failed to fetch'))
    renderScreen()
    await userEvent.setup().click(switchButton())
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
  })

  it('looks available again after a decision that was refused', async () => {
    mockDecide.mockResolvedValue({ error: 'Too many requests' })
    renderScreen()
    const wrapper = switchButton().closest('div')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests')
    await waitFor(() => expect(wrapper).not.toHaveClass('opacity-50'))
  })

  it('cannot be pressed once a decision is on its way', async () => {
    mockDecide.mockReturnValue(never)
    renderScreen()
    expect(switchButton().closest('[inert]')).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Allow' }))
    expect(screen.getByText(SWITCH_NAME).closest('[inert]')).not.toBeNull()
  })

  it.each(['Allow', 'Deny'])('looks unavailable while %s is on its way', async (button) => {
    mockDecide.mockReturnValue(never)
    renderScreen()
    const wrapper = switchButton().closest('div')
    expect(wrapper).not.toHaveClass('opacity-50')
    await userEvent.setup().click(screen.getByRole('button', { name: button }))
    expect(wrapper).toHaveClass('opacity-50')
  })
})

describe('ConsentScreen with an inactive plan (§8)', () => {
  it('replaces the permissions with the plan notice, an Upgrade link and Cancel only', async () => {
    mockDecide.mockResolvedValue({ redirectTo: 'https://claude.ai/cb?error=access_denied' })
    renderScreen({ planActive: false })
    expect(screen.getByText('Connecting apps needs a Cybond plan.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Upgrade' })).toHaveAttribute('href', '/upgrade')
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(mockDecide).toHaveBeenCalledWith({ decision: 'deny', nonce: 'nonce-1', scopes: [] }),
    )
  })
})

describe('ConsentScreen accessibility', () => {
  it('has no axe violations', async () => {
    const { container } = renderScreen({ runsLocally: true })
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no axe violations with an inactive plan', async () => {
    const { container } = renderScreen({ planActive: false })
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('ConsentScreen before the page is running', () => {
  it.each([
    [true, ['Deny', 'Allow']],
    [false, ['Cancel']],
  ])('holds its buttons (plan active: %s)', (planActive, names) => {
    const container = document.createElement('div')
    container.innerHTML = renderToString(<ConsentScreen {...PROPS} planActive={planActive} />)
    const buttons = [...container.querySelectorAll('button[type="button"]:not([role])')]

    expect(buttons.map((button) => button.textContent)).toEqual(names)
    for (const button of buttons) {
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).toBeDisabled()
    }
  })

  it('leaves the change of account live: its form signs out without scripts', () => {
    const container = document.createElement('div')
    container.innerHTML = renderToString(<ConsentScreen {...PROPS} />)
    const [submit, ...others] = container.querySelectorAll('form button[type="submit"]')
    expect(others).toEqual([])
    expect(submit).toHaveTextContent(SWITCH_NAME)
    expect(submit).toBeEnabled()
    expect(submit).not.toHaveAttribute('aria-disabled')
  })

  it.each([true, false])('releases them once running (plan active: %s)', (planActive) => {
    renderScreen({ planActive })

    for (const button of screen.getAllByRole('button')) {
      expect(button).not.toHaveAttribute('aria-disabled')
      expect(button).toBeEnabled()
    }
  })
})
