import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { ProfileSection } from './profile-section'
import * as profileActions from '@/server/actions/profile'

vi.mock('@/server/actions/profile', () => ({
  updateProfile: vi.fn(),
  setUsername: vi.fn(),
}))

const mockRefresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRefresh }),
}))

describe('ProfileSection', () => {
  beforeEach(() => {
    vi.mocked(profileActions.updateProfile).mockReset()
    vi.mocked(profileActions.setUsername).mockReset()
    mockRefresh.mockReset()
  })

  // A refresh re-renders the server props: the new initial values clear the
  // dirty state, and the sidebar's Profile link picks up a new username.
  it('refreshes the route after a successful profile save', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockResolvedValueOnce(undefined)
    render(<ProfileSection initialName="Crawford Young" initialBio="Hello" initialUsername="cy" />)
    await user.type(screen.getByLabelText('Name'), ' Jr')
    await act(async () => {
      await user.click(screen.getByRole('button', { name: 'Save profile' }))
    })
    expect(mockRefresh).toHaveBeenCalledTimes(1)
  })

  it('does not refresh the route when the profile save fails', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockRejectedValueOnce(new Error('boom'))
    render(<ProfileSection initialName="Crawford Young" initialBio="Hello" initialUsername="cy" />)
    await user.type(screen.getByLabelText('Name'), ' Jr')
    await act(async () => {
      await user.click(screen.getByRole('button', { name: 'Save profile' }))
    })
    expect(await screen.findByText('Could not save profile — try again.')).toBeInTheDocument()
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it('refreshes the route after a successful username save', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({
      data: { username: 'new_name' },
    })
    render(
      <ProfileSection initialName="Crawford Young" initialBio="Hello" initialUsername="old_name" />,
    )
    const usernameInput = screen.getByDisplayValue('old_name')
    await user.clear(usernameInput)
    await user.type(usernameInput, 'new_name')
    await act(async () => {
      await user.click(screen.getByRole('button', { name: 'Save username' }))
    })
    expect(mockRefresh).toHaveBeenCalledTimes(1)
  })

  it('does not refresh the route when the username is refused', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ error: 'Username unavailable' })
    render(
      <ProfileSection initialName="Crawford Young" initialBio="Hello" initialUsername="old_name" />,
    )
    const usernameInput = screen.getByDisplayValue('old_name')
    await user.clear(usernameInput)
    await user.type(usernameInput, 'new_name')
    await act(async () => {
      await user.click(screen.getByRole('button', { name: 'Save username' }))
    })
    expect(
      await screen.findByText("That username isn't available. Try another."),
    ).toBeInTheDocument()
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it('renders initial name, bio, and username values', () => {
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello there"
        initialUsername="crawford_young"
      />,
    )
    expect(screen.getByDisplayValue('Crawford Young')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Hello there')).toBeInTheDocument()
    expect(screen.getByDisplayValue('crawford_young')).toBeInTheDocument()
  })

  it('bio character count reflects the initial bio length', () => {
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello"
        initialUsername="crawford_young"
      />,
    )
    expect(screen.getByText('5/280')).toBeInTheDocument()
  })

  it('typing in the bio updates the character count', async () => {
    const user = userEvent.setup()
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio=""
        initialUsername="crawford_young"
      />,
    )
    const bio = screen.getByLabelText('Bio')
    await user.type(bio, 'hi there')
    expect(screen.getByText('8/280')).toBeInTheDocument()
  })

  it('profile save button is disabled when name and bio both equal initial values', () => {
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello"
        initialUsername="crawford_young"
      />,
    )
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled()
  })

  it('profile save button is enabled when name differs from initial', async () => {
    const user = userEvent.setup()
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello"
        initialUsername="crawford_young"
      />,
    )
    const name = screen.getByLabelText('Name')
    await user.type(name, ' Jr')
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeEnabled()
  })

  it('profile save button is enabled when bio differs from initial', async () => {
    const user = userEvent.setup()
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello"
        initialUsername="crawford_young"
      />,
    )
    const bio = screen.getByLabelText('Bio')
    await user.type(bio, '!')
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeEnabled()
  })

  it('calls updateProfile with current name and bio when profile save is clicked', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockResolvedValueOnce(undefined)
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello"
        initialUsername="crawford_young"
      />,
    )
    const name = screen.getByLabelText('Name')
    await user.type(name, ' Jr')
    await act(async () => {
      await user.click(screen.getByRole('button', { name: 'Save profile' }))
    })
    expect(profileActions.updateProfile).toHaveBeenCalledWith({
      name: 'Crawford Young Jr',
      bio: 'Hello',
    })
  })

  it('shows "Profile saved." after a successful profile save', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockResolvedValueOnce(undefined)
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello"
        initialUsername="crawford_young"
      />,
    )
    // Mounted empty before the save, so "Profile saved." is an announced insertion.
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()
    const name = screen.getByLabelText('Name')
    await user.type(name, ' Jr')
    await act(async () => {
      await user.click(screen.getByRole('button', { name: 'Save profile' }))
    })
    expect(status).toHaveTextContent('Profile saved.')
    expect(status).toHaveClass('text-success-text')
  })

  it('shows "Could not save profile — try again." when updateProfile rejects', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockRejectedValueOnce(new Error('boom'))
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello"
        initialUsername="crawford_young"
      />,
    )
    const name = screen.getByLabelText('Name')
    await user.type(name, ' Jr')
    await act(async () => {
      await user.click(screen.getByRole('button', { name: 'Save profile' }))
    })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save profile — try again.')
    expect(alert).toHaveClass('text-destructive-text')
  })

  it('calls updateProfile with bio: "" when bio is cleared', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockResolvedValueOnce(undefined)
    render(
      <ProfileSection
        initialName="Crawford Young"
        initialBio="Hello"
        initialUsername="crawford_young"
      />,
    )
    const bio = screen.getByLabelText('Bio')
    await user.clear(bio)
    await act(async () => {
      await user.click(screen.getByRole('button', { name: 'Save profile' }))
    })
    expect(profileActions.updateProfile).toHaveBeenCalledWith({
      name: 'Crawford Young',
      bio: '',
    })
  })

  describe('username block', () => {
    const setUsernameMock = vi.mocked(profileActions.setUsername)

    it('username save is disabled when value equals initialUsername', () => {
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="crawford_young"
        />,
      )
      expect(screen.getByDisplayValue('crawford_young')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Save username' })).toBeDisabled()
    })

    it('username save is disabled below the minimum length', async () => {
      const user = userEvent.setup()
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'ab')
      expect(screen.getByRole('button', { name: 'Save username' })).toBeDisabled()
    })

    it('calls setUsername with the current input value when username save is clicked', async () => {
      const user = userEvent.setup()
      setUsernameMock.mockResolvedValueOnce({ data: { username: 'new_name' } })
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'new_name')
      await act(async () => {
        await user.click(screen.getByRole('button', { name: 'Save username' }))
      })
      expect(profileActions.setUsername).toHaveBeenCalledWith('new_name')
    })

    it('shows "Username saved." after a successful username save', async () => {
      const user = userEvent.setup()
      setUsernameMock.mockResolvedValueOnce({ data: { username: 'new_name' } })
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      // A polite live region already on the page receives the confirmation.
      const region = screen
        .getByText(/Friends find you by username/)
        .closest('[aria-live="polite"]') as HTMLElement
      expect(region).not.toBeNull()
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'new_name')
      await act(async () => {
        await user.click(screen.getByRole('button', { name: 'Save username' }))
      })
      const saved = await screen.findByText('Username saved.')
      expect(region).toContainElement(saved)
      expect(saved).toHaveClass('text-success-text')
    })

    it('shows the unavailable copy for a taken or reserved name', async () => {
      const user = userEvent.setup()
      setUsernameMock.mockResolvedValueOnce({ error: 'Username unavailable' })
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'new_name')
      await act(async () => {
        await user.click(screen.getByRole('button', { name: 'Save username' }))
      })
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent("That username isn't available. Try another.")
      expect(alert).toHaveClass('text-destructive-text')
    })

    it('shows the rate-limit copy', async () => {
      const user = userEvent.setup()
      setUsernameMock.mockResolvedValueOnce({ error: 'Too many requests' })
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'new_name')
      await act(async () => {
        await user.click(screen.getByRole('button', { name: 'Save username' }))
      })
      expect(
        await screen.findByText('Too many attempts — wait a moment and try again.'),
      ).toBeInTheDocument()
    })

    it('shows the rename-limit copy', async () => {
      const user = userEvent.setup()
      setUsernameMock.mockResolvedValueOnce({ error: 'Rename limit reached' })
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'new_name')
      await act(async () => {
        await user.click(screen.getByRole('button', { name: 'Save username' }))
      })
      expect(
        await screen.findByText('You can only change your username once every 14 days.'),
      ).toBeInTheDocument()
    })

    it('shows the format copy for a flattened zod error', async () => {
      const user = userEvent.setup()
      setUsernameMock.mockResolvedValueOnce({
        error: { formErrors: ['too short'], fieldErrors: {} },
      })
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'new_name')
      await act(async () => {
        await user.click(screen.getByRole('button', { name: 'Save username' }))
      })
      expect(
        await screen.findByText('3–20 characters: lowercase letters, numbers, underscores only.'),
      ).toBeInTheDocument()
    })

    it('shows the fallback copy when the action throws', async () => {
      const user = userEvent.setup()
      setUsernameMock.mockRejectedValueOnce(new Error('network down'))
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'new_name')
      await act(async () => {
        await user.click(screen.getByRole('button', { name: 'Save username' }))
      })
      expect(await screen.findByText('Could not save username — try again.')).toBeInTheDocument()
    })

    it('sanitizes typed input — lowercases and strips invalid characters', async () => {
      const user = userEvent.setup()
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      const usernameInput = screen.getByDisplayValue('old_name')
      await user.clear(usernameInput)
      await user.type(usernameInput, 'Ada Lovelace!')
      expect(screen.getByDisplayValue('adalovelace')).toBeInTheDocument()
    })

    it('renders the "Friends find you by username" help copy', () => {
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="old_name"
        />,
      )
      expect(
        screen.getByText(
          'Friends find you by username. 3–20 characters, lowercase letters, numbers, underscores.',
        ),
      ).toBeInTheDocument()
    })
  })

  describe('public profile link', () => {
    it('shows a "View public profile" link to /u/<username> when initialUsername is set', () => {
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="crawford_young"
        />,
      )
      const link = screen.getByRole('link', { name: 'View public profile' })
      expect(link).toHaveAttribute('href', '/u/crawford_young')
    })

    // happy-dom computes no colours, so axe can't measure this contrast. The
    // brand accent (`text-primary`) measured 2.43:1 on the light card (#104);
    // the link takes the repo's text-link treatment instead — foreground text,
    // told apart from the copy around it by its underline.
    it('styles the link with the accessible text-link treatment, not the brand accent', () => {
      render(
        <ProfileSection
          initialName="Crawford Young"
          initialBio="Hello"
          initialUsername="crawford_young"
        />,
      )
      const link = screen.getByRole('link', { name: 'View public profile' })
      expect(link).toHaveClass('text-foreground', 'underline')
      expect(link.className).not.toMatch(/\btext-(primary|accent)\b/)
    })

    it('shows "Set a username to get your profile page." and no link when initialUsername is empty', () => {
      render(<ProfileSection initialName="Crawford Young" initialBio="Hello" initialUsername="" />)
      expect(screen.getByText('Set a username to get your profile page.')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'View public profile' })).not.toBeInTheDocument()
    })
  })

  // #128: a browser-local choice, folded into the Profile card as one plain
  // row rather than a card of its own. localStorage, so it applies at once.
  describe('Show intro animation', () => {
    const SWITCH_NAME = 'Show intro animation'

    function introSwitch(): HTMLElement {
      return screen.getByRole('switch', { name: SWITCH_NAME })
    }

    function renderSection(): ReturnType<typeof render> {
      return render(
        <ProfileSection initialName="Crawford Young" initialBio="Hello" initialUsername="cy" />,
      )
    }

    beforeEach(() => localStorage.clear())
    afterEach(() => {
      vi.restoreAllMocks()
      localStorage.clear()
    })

    it('is off once the intro has played', () => {
      localStorage.setItem(INTRO_STORAGE_KEY, 'off')
      renderSection()
      expect(introSwitch()).toHaveAttribute('aria-checked', 'false')
    })

    it('is on while the intro is still due to play', () => {
      renderSection()
      expect(introSwitch()).toHaveAttribute('aria-checked', 'true')
    })

    it('turning it on saves the choice, so the intro plays on the next load', async () => {
      localStorage.setItem(INTRO_STORAGE_KEY, 'off')
      renderSection()
      await userEvent.click(introSwitch())
      expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('on')
      expect(introSwitch()).toHaveAttribute('aria-checked', 'true')
    })

    it('turning it off saves that too', async () => {
      localStorage.setItem(INTRO_STORAGE_KEY, 'on')
      renderSection()
      await userEvent.click(introSwitch())
      expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
      expect(introSwitch()).toHaveAttribute('aria-checked', 'false')
    })

    it('explains in one short line that it plays once', () => {
      renderSection()
      expect(introSwitch()).toHaveAccessibleDescription('Plays once on your next visit.')
    })

    it('is a plain row at the end of the Profile card, with no heading of its own', () => {
      renderSection()
      expect(screen.getAllByRole('heading')).toHaveLength(1)
      const link = screen.getByRole('link', { name: 'View public profile' })
      expect(link.compareDocumentPosition(introSwitch()) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      )
    })

    // Same row shape as Calendar's "24-hour time": switch beside a column
    // holding the label over its help line.
    it('sets the label and its help line in one column beside the switch', () => {
      renderSection()
      const row = introSwitch().parentElement as HTMLElement
      const label = screen.getByText(SWITCH_NAME, { selector: 'label' })
      const help = screen.getByText('Plays once on your next visit.')
      expect(row).toHaveClass('flex', 'items-center', 'gap-3')
      expect(label.parentElement).toBe(help.parentElement)
      expect(label.parentElement?.parentElement).toBe(row)
    })

    it('is disabled, with the reason, when the browser blocks storage', () => {
      vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
        throw new Error('SecurityError')
      })
      renderSection()
      expect(introSwitch()).toBeDisabled()
      expect(introSwitch()).toHaveAccessibleDescription(/browser is blocking site storage/i)
    })

    it('says so, and keeps the old state, when the browser refuses the write', async () => {
      vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
        getItem: () => 'off',
        setItem: () => {
          throw new Error('QuotaExceededError')
        },
      } as unknown as Storage)
      renderSection()
      await userEvent.click(introSwitch())
      expect(screen.getByRole('alert')).toHaveTextContent(/could not save/i)
      expect(introSwitch()).toHaveAttribute('aria-checked', 'false')
    })

    it('has no axe violations', async () => {
      const { container } = renderSection()
      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
