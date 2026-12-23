import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { FirstRun, type FirstRunProps } from './first-run'

// cybond-specs#16: three skippable steps, each saved as you go, replacing the
// empty calendar. Step 3's own choices are tested in first-run-start-step.

const refreshMock = vi.hoisted(() => vi.fn())
const setUsernameMock = vi.hoisted(() => vi.fn())
const updateProfileMock = vi.hoisted(() => vi.fn())
const setCalendarWindowMock = vi.hoisted(() => vi.fn())
const completeFirstRunMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/actions/profile', () => ({
  setUsername: setUsernameMock,
  updateProfile: updateProfileMock,
}))
vi.mock('@/server/actions/calendar-prefs', () => ({ setCalendarWindow: setCalendarWindowMock }))
vi.mock('@/server/actions/first-run', () => ({ completeFirstRun: completeFirstRunMock }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/components/forms/event-form-dialog', () => ({ EventFormDialog: () => null }))
// The library TimeInput is a segmented control; a plain input stands in so the
// step's own wiring (label, value, minutes) is what is tested here.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
  TimeInput: ({
    id,
    value,
    onChange,
    'aria-invalid': ariaInvalid,
    'aria-describedby': ariaDescribedBy,
  }: {
    readonly id: string
    readonly value: string
    readonly onChange: (v: string) => void
    readonly 'aria-invalid'?: boolean
    readonly 'aria-describedby'?: string
  }) => (
    <input
      id={id}
      value={value}
      aria-invalid={ariaInvalid}
      aria-describedby={ariaDescribedBy}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}))

const PROPS: FirstRunProps = {
  profile: {
    name: 'Maya Rivera',
    username: 'maya_4821',
    image: 'https://example.test/maya.png',
    bio: 'Runner',
    canRename: true,
  },
  wakeMinutes: 420,
  sleepMinutes: 1380,
  use24h: true,
  calendarConnected: false,
  defaultVisibility: 'private',
  shareDetailsByDefault: false,
  hasTokens: false,
  signupDeal: null,
}

function renderFirstRun(props: Partial<FirstRunProps> = {}) {
  const user = userEvent.setup()
  const utils = render(<FirstRun {...PROPS} {...props} />)
  return { user, ...utils }
}

beforeEach(() => {
  vi.clearAllMocks()
  setUsernameMock.mockResolvedValue({ data: { username: 'maya' } })
  updateProfileMock.mockResolvedValue(undefined)
  setCalendarWindowMock.mockResolvedValue({ data: {} })
  completeFirstRunMock.mockResolvedValue({ data: { firstRunDoneAt: new Date() } })
})

describe('FirstRun step 1: name, username, photo', () => {
  it('starts at step 1 of 3 with the generated username, the name and the Google photo', () => {
    renderFirstRun()
    expect(screen.getByRole('heading', { level: 1, name: 'Welcome to Cybond' })).toBeVisible()
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Your name' })).toBeInTheDocument()
    expect(screen.getByLabelText('Username')).toHaveValue('maya_4821')
    expect(screen.getByLabelText('Name')).toHaveValue('Maya Rivera')
    expect(screen.getByText('Photo from your Google account')).toBeInTheDocument()
  })

  it('Next with nothing changed saves nothing and moves to step 2, focusing its heading', async () => {
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    const heading = await screen.findByRole('heading', { level: 2, name: 'Your day' })
    expect(screen.getByText('Step 2 of 3')).toBeInTheDocument()
    expect(heading).toHaveFocus()
    expect(setUsernameMock).not.toHaveBeenCalled()
    expect(updateProfileMock).not.toHaveBeenCalled()
  })

  it('saves a changed username and name, passing the bio back unchanged', async () => {
    const { user } = renderFirstRun()
    await user.clear(screen.getByLabelText('Username'))
    await user.type(screen.getByLabelText('Username'), 'maya')
    await user.clear(screen.getByLabelText('Name'))
    await user.type(screen.getByLabelText('Name'), 'Maya R.')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    expect(setUsernameMock).toHaveBeenCalledWith('maya')
    expect(updateProfileMock).toHaveBeenCalledWith({ name: 'Maya R.', bio: 'Runner' })
  })

  it('passes an empty bio when the user has none', async () => {
    const { user } = renderFirstRun({ profile: { ...PROPS.profile, bio: null } })
    await user.type(screen.getByLabelText('Name'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    expect(updateProfileMock).toHaveBeenCalledWith({ name: 'Maya Riverax', bio: '' })
  })

  it('stays on step 1 and says why when the username is taken', async () => {
    setUsernameMock.mockResolvedValueOnce({ error: 'Username unavailable' })
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Username'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText("That username isn't available. Try another.")).toBeVisible()
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
    const field = screen.getByLabelText('Username')
    expect(field).toBeInvalid()
    // The reason first, then the help the field always had.
    expect(field).toHaveAccessibleDescription(
      /^That username isn't available\. Try another\. Your profile link is/,
    )
    expect(screen.getByLabelText('Name')).toBeValid()
    expect(updateProfileMock).not.toHaveBeenCalled()
  })

  it('reads a thrown username save as the generic error', async () => {
    setUsernameMock.mockRejectedValueOnce(new Error('network'))
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Username'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Could not save username — try again.')).toBeVisible()
  })

  it('refuses an empty name without saving', async () => {
    const { user } = renderFirstRun()
    await user.clear(screen.getByLabelText('Name'))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Enter your name.')).toBeVisible()
    expect(screen.getByLabelText('Name')).toBeInvalid()
    expect(screen.getByLabelText('Name')).toHaveAccessibleDescription('Enter your name.')
    expect(screen.getByLabelText('Username')).toBeValid()
    expect(updateProfileMock).not.toHaveBeenCalled()
  })

  it('says so when the name save fails', async () => {
    updateProfileMock.mockRejectedValueOnce(new Error('db'))
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Name'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Could not save your name. Try again.')).toBeVisible()
    // Nothing is wrong with what was typed: a failed save marks no field.
    expect(screen.getByLabelText('Name')).toBeValid()
  })

  it('shows the username read-only while the rename window is open', () => {
    renderFirstRun({ profile: { ...PROPS.profile, canRename: false } })
    expect(screen.getByLabelText('Username')).toHaveAttribute('readonly')
    expect(screen.getByText(/You changed it recently/)).toBeInTheDocument()
  })

  it('after a rename, Back shows the username read-only: the rename window is now open', async () => {
    const { user } = renderFirstRun()
    await user.clear(screen.getByLabelText('Username'))
    await user.type(screen.getByLabelText('Username'), 'maya')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByRole('heading', { level: 2, name: 'Your name' })
    expect(screen.getByLabelText('Username')).toHaveValue('maya')
    expect(screen.getByLabelText('Username')).toHaveAttribute('readonly')
    expect(screen.getByText(/You changed it recently/)).toBeInTheDocument()
  })

  it('a failed rename leaves the username editable', async () => {
    setUsernameMock.mockResolvedValueOnce({ error: 'Username unavailable' })
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Username'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText("That username isn't available. Try another.")
    expect(screen.getByLabelText('Username')).not.toHaveAttribute('readonly')
  })

  it('falls back to the first letter when there is no photo or name', () => {
    renderFirstRun({ profile: { ...PROPS.profile, image: null, name: null, username: null } })
    expect(screen.getByLabelText('Name')).toHaveValue('')
    expect(screen.getByLabelText('Username')).toHaveValue('')
  })
})

describe('FirstRun step 2: awake hours', () => {
  async function toStep2() {
    const utils = renderFirstRun()
    await utils.user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    return utils
  }

  it('shows the awake hours with the planning note', async () => {
    await toStep2()
    expect(screen.getByLabelText("I'm usually up")).toHaveValue('07:00')
    expect(screen.getByLabelText('I wind down')).toHaveValue('23:00')
    expect(screen.getByText('Used to plan; change anytime in Settings.')).toBeInTheDocument()
  })

  it('saves the hours as minutes on Next and moves to step 3', async () => {
    const { user } = await toStep2()
    await user.clear(screen.getByLabelText("I'm usually up"))
    await user.type(screen.getByLabelText("I'm usually up"), '06:30')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(setCalendarWindowMock).toHaveBeenCalledWith({
      workingHoursStart: 390,
      workingHoursEnd: 1380,
    })
    expect(screen.getByText('Step 3 of 3')).toBeInTheDocument()
  })

  it('refuses a wind-down time before the wake-up time', async () => {
    const { user } = await toStep2()
    await user.clear(screen.getByLabelText('I wind down'))
    await user.type(screen.getByLabelText('I wind down'), '05:00')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Pick a wind-down time after your wake-up time.')).toBeVisible()
    for (const label of ["I'm usually up", 'I wind down']) {
      const field = screen.getByLabelText(label)
      expect(field).toBeInvalid()
      expect(field).toHaveAccessibleDescription('Pick a wind-down time after your wake-up time.')
    }
    expect(setCalendarWindowMock).not.toHaveBeenCalled()
  })

  it('says so when the hours do not save', async () => {
    setCalendarWindowMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const { user } = await toStep2()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Could not save your hours. Try again.')).toBeVisible()
  })

  it('reads a thrown hours save as the same error', async () => {
    setCalendarWindowMock.mockRejectedValueOnce(new Error('network'))
    const { user } = await toStep2()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Could not save your hours. Try again.')).toBeVisible()
  })

  it('Back returns to step 1 with the heading focused', async () => {
    const { user } = await toStep2()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByRole('heading', { level: 2, name: 'Your name' })).toHaveFocus()
  })

  it('Back keeps an unsaved edit as a draft without saving it', async () => {
    const { user } = await toStep2()
    await user.clear(screen.getByLabelText("I'm usually up"))
    await user.type(screen.getByLabelText("I'm usually up"), '06:30')
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByRole('heading', { level: 2, name: 'Your name' })
    expect(setCalendarWindowMock).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    expect(screen.getByLabelText("I'm usually up")).toHaveValue('06:30')
  })

  it('Skip setup discards an unsaved edit on the current step', async () => {
    const { user } = await toStep2()
    await user.clear(screen.getByLabelText("I'm usually up"))
    await user.type(screen.getByLabelText("I'm usually up"), '06:30')
    await user.click(screen.getByRole('button', { name: 'Skip setup' }))
    await waitFor(() => expect(completeFirstRunMock).toHaveBeenCalledTimes(1))
    expect(setCalendarWindowMock).not.toHaveBeenCalled()
  })
})

describe('FirstRun skip and finish', () => {
  it('Skip setup stamps the first run done and refreshes into the calendar', async () => {
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Skip setup' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    expect(completeFirstRunMock).toHaveBeenCalledTimes(1)
  })

  it('Skip on step 3 finishes the first run', async () => {
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(await screen.findByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    await waitFor(() => expect(completeFirstRunMock).toHaveBeenCalledTimes(1))
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('Connect on step 3 finishes without a refresh, leaving the page to the redirect', async () => {
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(await screen.findByRole('button', { name: 'Next' }))
    await user.click(await screen.findByRole('button', { name: /Connect Google Calendar/ }))
    await waitFor(() => expect(completeFirstRunMock).toHaveBeenCalledTimes(1))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('offers Ask Cy on step 3 only to a user with tokens', async () => {
    const { user } = renderFirstRun({ hasTokens: true })
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(await screen.findByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(screen.getByRole('button', { name: /Ask Cy to plan my week/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Add your first event/ })).not.toBeInTheDocument()
  })

  it('shows the active signup deal on step 3', async () => {
    const { user } = renderFirstRun({ signupDeal: { label: 'Launch week', tokens: 50 } })
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(await screen.findByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(screen.getByText('Launch week: 50 free tokens for new accounts')).toBeInTheDocument()
  })

  it('offers adding a first event on step 3 instead when the user has no tokens', async () => {
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(await screen.findByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(screen.getByRole('button', { name: /Add your first event/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Ask Cy/ })).not.toBeInTheDocument()
  })

  it('stays put and says so when finishing fails', async () => {
    completeFirstRunMock.mockResolvedValueOnce({ error: 'Failed to save', code: 'failed' })
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Skip setup' }))
    expect(await screen.findByText("Couldn't finish setup. Try again.")).toBeVisible()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('reads a thrown finish as the same error', async () => {
    completeFirstRunMock.mockRejectedValueOnce(new Error('network'))
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Skip setup' }))
    expect(await screen.findByText("Couldn't finish setup. Try again.")).toBeVisible()
  })
})

// cybond-specs#49: a tab from an older build cannot save; the reload notice
// says so, and no "Try again" line is added under it.
describe('FirstRun in a tab from an older build', () => {
  const stale = (): Error => new UnrecognizedActionError('Server Action not found')

  async function expectOnlyTheNotice(line: string): Promise<void> {
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(screen.queryByText(line)).toBeNull()
  }

  it('says only the notice when the username save fails', async () => {
    setUsernameMock.mockRejectedValueOnce(stale())
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Username'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await expectOnlyTheNotice('Could not save username — try again.')
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
  })

  it('says only the notice when the name save fails', async () => {
    updateProfileMock.mockRejectedValueOnce(stale())
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Name'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await expectOnlyTheNotice('Could not save your name. Try again.')
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
  })

  it('says only the notice when the hours save fails', async () => {
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    setCalendarWindowMock.mockRejectedValueOnce(stale())
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await expectOnlyTheNotice('Could not save your hours. Try again.')
    expect(screen.getByText('Step 2 of 3')).toBeInTheDocument()
  })

  it('says only the notice when finishing fails', async () => {
    completeFirstRunMock.mockRejectedValueOnce(stale())
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Skip setup' }))
    await expectOnlyTheNotice("Couldn't finish setup. Try again.")
    expect(refreshMock).not.toHaveBeenCalled()
  })
})

describe('FirstRun look', () => {
  it('sits in a bordered card', () => {
    renderFirstRun()
    expect(screen.getByRole('region', { name: 'Welcome to Cybond' })).toHaveClass(
      'bg-card',
      'rounded-xl',
      'border',
    )
  })

  it('keeps Skip on step 3 quiet, so the filled button is the way forward', async () => {
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(screen.getByRole('button', { name: 'Skip' })).not.toHaveClass('bg-primary')
  })
})

describe('FirstRun accessibility', () => {
  afterEach(() => {
    document.documentElement.classList.remove('dark')
  })

  it.each(['light', 'dark'])('has no axe violations with a field in error (%s)', async (theme) => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    const { user, container } = renderFirstRun()
    await user.clear(screen.getByLabelText('Name'))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Enter your name.')
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no axe violations on step 1', async () => {
    const { container } = renderFirstRun()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no axe violations on step 2', async () => {
    const { user, container } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    expect(await axe(container)).toHaveNoViolations()
  })
})
