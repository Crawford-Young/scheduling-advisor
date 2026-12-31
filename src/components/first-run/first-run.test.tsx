import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { PROFILE_NAME_MAX } from '@/lib/schemas/profile'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { FirstRun, type FirstRunProps } from './first-run'

// cybond-specs#16: three skippable steps, each saved as you go, replacing the
// empty calendar. Step 3's own choices are tested in first-run-start-step.

const refreshMock = vi.hoisted(() => vi.fn())
const setUsernameMock = vi.hoisted(() => vi.fn())
const saveProfileMock = vi.hoisted(() => vi.fn())
const saveCalendarPrefsMock = vi.hoisted(() => vi.fn())
const completeFirstRunMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/actions/profile', () => ({
  setUsername: setUsernameMock,
  saveProfile: saveProfileMock,
}))
vi.mock('@/server/actions/calendar-prefs', () => ({ saveCalendarPrefs: saveCalendarPrefsMock }))
vi.mock('@/server/actions/first-run', () => ({ completeFirstRun: completeFirstRunMock }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: vi.fn() }))
vi.mock('@/components/forms/event-form-dialog', () => ({
  EventFormDialog: (props: { readonly initialValues?: { readonly startAt?: string } }) => (
    <div data-testid="seed" data-start={props.initialValues?.startAt} />
  ),
}))
// The library TimeInput is a segmented control; a plain input stands in so the
// step's own wiring (label, value, minutes) is what is tested here.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
  TimeInput: ({
    id,
    value,
    onChange,
    ...aria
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
      aria-invalid={aria['aria-invalid']}
      aria-describedby={aria['aria-describedby']}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}))

const PROPS: FirstRunProps = {
  profile: {
    name: 'Maya Rivera',
    username: 'maya_4821',
    image: 'https://example.test/maya.png',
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

async function changeWake(user: UserEvent): Promise<void> {
  await user.clear(await screen.findByLabelText("I'm usually up"))
  await user.type(screen.getByLabelText("I'm usually up"), '06:30')
}

/** From step 1 to step 3, changing nothing. */
async function toStep3(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Next' }))
  await screen.findByRole('heading', { level: 2, name: 'Your day' })
  await user.click(screen.getByRole('button', { name: 'Next' }))
}

beforeEach(() => {
  vi.clearAllMocks()
  setUsernameMock.mockResolvedValue({ data: { username: 'maya' } })
  saveProfileMock.mockResolvedValue(undefined)
  saveCalendarPrefsMock.mockResolvedValue({ data: {} })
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
    expect(saveProfileMock).not.toHaveBeenCalled()
  })

  it('saves a changed username and name, sending the name alone', async () => {
    const { user } = renderFirstRun()
    await user.clear(screen.getByLabelText('Username'))
    await user.type(screen.getByLabelText('Username'), 'maya')
    await user.clear(screen.getByLabelText('Name'))
    await user.type(screen.getByLabelText('Name'), 'Maya R.')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    expect(setUsernameMock).toHaveBeenCalledWith('maya')
    expect(saveProfileMock).toHaveBeenCalledWith({ name: 'Maya R.' })
  })

  it('stays on step 1 and says why when the username is taken', async () => {
    setUsernameMock.mockResolvedValueOnce({ error: 'Username unavailable' })
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Username'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText("That username isn't available. Try another.")).toBeVisible()
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
    expect(saveProfileMock).not.toHaveBeenCalled()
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
    expect(saveProfileMock).not.toHaveBeenCalled()
  })

  it('caps the name field at the profile limit', () => {
    renderFirstRun()
    expect(screen.getByLabelText('Name')).toHaveAttribute('maxlength', String(PROFILE_NAME_MAX))
  })

  it('names the limit for an edited name that is still over it, without saving', async () => {
    // A prefilled name can be longer than the field's cap, which only stops typing.
    const name = 'a'.repeat(PROFILE_NAME_MAX + 5)
    const { user } = renderFirstRun({ profile: { ...PROPS.profile, name } })
    await user.type(screen.getByLabelText('Name'), '{Backspace}')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText(`Use ${PROFILE_NAME_MAX} characters at most.`)).toBeVisible()
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true')
    expect(saveProfileMock).not.toHaveBeenCalled()
  })

  it('leaves an untouched long name alone and moves on', async () => {
    const name = 'a'.repeat(PROFILE_NAME_MAX + 5)
    const { user } = renderFirstRun({ profile: { ...PROPS.profile, name } })
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
    expect(saveProfileMock).not.toHaveBeenCalled()
  })

  it('says so when the name save fails', async () => {
    saveProfileMock.mockRejectedValueOnce(new Error('db'))
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Name'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Could not save your name. Try again.')).toBeVisible()
  })

  it('sends the name put back after a save with no answer, as that save may be stored', async () => {
    saveProfileMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Name'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Could not save your name. Try again.')
    await user.type(screen.getByLabelText('Name'), '{Backspace}')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Step 2 of 3')
    expect(saveProfileMock).toHaveBeenLastCalledWith({ name: 'Maya Rivera' })
  })

  it('sends the username put back after a save with no answer', async () => {
    setUsernameMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Username'), 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Could not save username — try again.')
    await user.type(screen.getByLabelText('Username'), '{Backspace}')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Step 2 of 3')
    expect(setUsernameMock).toHaveBeenLastCalledWith('maya_4821')
  })

  it('leaves an untouched name with spaces around it alone', async () => {
    const { user } = renderFirstRun({ profile: { ...PROPS.profile, name: ' Maya Rivera ' } })
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Step 2 of 3')
    expect(saveProfileMock).not.toHaveBeenCalled()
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
    expect(screen.queryByText('Photo from your Google account')).not.toBeInTheDocument()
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
    expect(
      screen.getByText('Sets the hours your calendar shows; change anytime in Settings.'),
    ).toBeInTheDocument()
  })

  it('saves the hours as minutes on Next and moves to step 3', async () => {
    const { user } = await toStep2()
    await user.clear(screen.getByLabelText("I'm usually up"))
    await user.type(screen.getByLabelText("I'm usually up"), '06:30')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(saveCalendarPrefsMock).toHaveBeenCalledWith({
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
    expect(
      await screen.findByText('Pick a time after you wake up, midnight at the latest.'),
    ).toBeVisible()
    expect(saveCalendarPrefsMock).not.toHaveBeenCalled()
  })

  it('sends no hours when none were changed here, and a second Next sends them only once', async () => {
    // Another tab may have saved other hours since this page loaded.
    const { user } = await toStep2()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(saveCalendarPrefsMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Back' }))
    await changeWake(user)
    for (const again of [false, true]) {
      if (again) await user.click(screen.getByRole('button', { name: 'Back' }))
      await user.click(await screen.findByRole('button', { name: 'Next' }))
      await screen.findByRole('heading', { level: 2, name: 'Start' })
    }
    expect(saveCalendarPrefsMock).toHaveBeenCalledTimes(1)
  })

  it('saves a 12:00 AM wind-down as the end of the day', async () => {
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.clear(await screen.findByLabelText('I wind down'))
    await user.type(screen.getByLabelText('I wind down'), '00:00')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(saveCalendarPrefsMock).toHaveBeenCalledWith({
      workingHoursStart: 420,
      workingHoursEnd: 1440,
    })
  })

  it('offers a first habit inside the hours set here', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 7, 23, 30))
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await changeWake(user)
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(await screen.findByRole('button', { name: /Add something that repeats/ }))
    await user.click(screen.getByRole('button', { name: 'Read' }))

    // Up at 06:30, so the first full hour is 07:00 the next day.
    expect(screen.getByTestId('seed')).toHaveAttribute(
      'data-start',
      new Date(2026, 0, 8, 7).toISOString(),
    )
    vi.useRealTimers()
  })

  it('shows a stored end-of-day wind-down as 00:00', async () => {
    const { user } = renderFirstRun({ sleepMinutes: 1440 })
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByLabelText('I wind down')).toHaveValue('00:00')
  })

  it('says so when the hours do not save', async () => {
    saveCalendarPrefsMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const { user } = await toStep2()
    await changeWake(user)
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Could not save your hours. Try again.')).toBeVisible()
  })

  it('sends the hours put back after a save with no answer, as that save may be stored', async () => {
    saveCalendarPrefsMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await changeWake(user)
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Could not save your hours. Try again.')
    await user.clear(screen.getByLabelText("I'm usually up"))
    await user.type(screen.getByLabelText("I'm usually up"), '07:00')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Step 3 of 3')
    expect(saveCalendarPrefsMock).toHaveBeenLastCalledWith({
      workingHoursStart: 420,
      workingHoursEnd: 1380,
    })
  })

  it('reads a thrown hours save as the same error', async () => {
    saveCalendarPrefsMock.mockRejectedValueOnce(new Error('network'))
    const { user } = await toStep2()
    await changeWake(user)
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
    expect(saveCalendarPrefsMock).not.toHaveBeenCalled()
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
    expect(saveCalendarPrefsMock).not.toHaveBeenCalled()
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
    await toStep3(user)
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    await waitFor(() => expect(completeFirstRunMock).toHaveBeenCalledTimes(1))
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('Connect on step 3 finishes without a refresh, leaving the page to the redirect', async () => {
    const { user } = renderFirstRun()
    await toStep3(user)
    await user.click(await screen.findByRole('button', { name: /Connect Google Calendar/ }))
    await waitFor(() => expect(completeFirstRunMock).toHaveBeenCalledTimes(1))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('offers Ask Cy on step 3 only to a user with tokens', async () => {
    const { user } = renderFirstRun({ hasTokens: true })
    await toStep3(user)
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(screen.getByRole('button', { name: /Ask Cy to plan my week/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Add your first event/ })).not.toBeInTheDocument()
  })

  it('shows the active signup deal on step 3', async () => {
    const { user } = renderFirstRun({ signupDeal: { label: 'Launch week', tokens: 50 } })
    await toStep3(user)
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    expect(screen.getByText('Launch week: 50 free tokens for new accounts')).toBeInTheDocument()
  })

  it('offers adding a first event on step 3 instead when the user has no tokens', async () => {
    const { user } = renderFirstRun()
    await toStep3(user)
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
    saveProfileMock.mockRejectedValueOnce(stale())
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
    saveCalendarPrefsMock.mockRejectedValueOnce(stale())
    await changeWake(user)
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

describe('FirstRun after a reload with the event editor open (#799)', () => {
  it("steps off the history entries the editor's Back held", () => {
    vi.useFakeTimers()
    const go = vi.spyOn(window.history, 'go').mockImplementation(() => {})
    window.history.replaceState({ backGuard: 2 }, '')
    try {
      renderFirstRun()
      vi.runOnlyPendingTimers()
      expect(go).toHaveBeenCalledExactlyOnceWith(-2)
    } finally {
      window.history.replaceState(null, '')
      go.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('FirstRun accessibility', () => {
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

describe('FirstRun step card and field errors', () => {
  const NAME_REQUIRED = 'Enter your name.'
  const USERNAME_TAKEN = "That username isn't available. Try another."
  const ORDER = 'Pick a time after you wake up, midnight at the latest.'

  function expectCard(inside: HTMLElement): void {
    const card = inside.closest('.bg-card.border-border.rounded-xl.border')
    expect(card).not.toBeNull()
    expect(card).toHaveClass('p-4', 'sm:p-6')
  }

  function expectUnmarked(...fields: readonly HTMLElement[]): void {
    for (const field of fields) expect(field).not.toHaveAttribute('aria-invalid', 'true')
  }

  async function toStep2(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Your day' })
  }

  // In dark mode the library's muted fill is the card's own colour, so the circle would vanish.
  it('raises the initial off the card behind it', () => {
    renderFirstRun()
    expect(screen.getByText('M')).toHaveClass('bg-surface-raised')
    expect(screen.getByText('M')).not.toHaveClass('bg-muted')
  })

  it('puts each step’s content in a card', async () => {
    const { user } = renderFirstRun()
    expectCard(screen.getByLabelText('Username'))
    await toStep2(user)
    expectCard(screen.getByLabelText("I'm usually up"))
  })

  it('makes the step 3 Skip a ghost button', async () => {
    const { user } = renderFirstRun()
    await toStep2(user)
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByRole('heading', { level: 2, name: 'Start' })
    const skip = screen.getByRole('button', { name: 'Skip' })
    expect(skip).toHaveClass('hover:bg-accent')
    expect(skip.className).not.toMatch(/(^| )bg-primary( |$)/)
  })

  it('ties an empty name to its field, until the next submit', async () => {
    const { user } = renderFirstRun()
    const name = screen.getByLabelText('Name')
    await user.clear(name)
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(name).toHaveAttribute('aria-invalid', 'true')
    expect(name).toHaveAccessibleDescription(NAME_REQUIRED)
    expectUnmarked(screen.getByLabelText('Username'))

    await user.type(name, 'Maya')
    expect(name).toHaveAttribute('aria-invalid', 'true')
    await toStep2(user)
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expectUnmarked(screen.getByLabelText('Name'), screen.getByLabelText('Username'))
  })

  it.each([
    ['Too many requests', 'Too many attempts — wait a moment and try again.'],
    ['Unauthorized', 'Could not save username — try again.'],
  ])('marks no field when the username save returns %s', async (error, message) => {
    setUsernameMock.mockResolvedValue({ error })
    const { user } = renderFirstRun()
    const username = screen.getByLabelText('Username')
    await user.type(username, 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText(message)).toBeVisible()
    expect(username).not.toHaveAttribute('aria-invalid')
    expect(username).not.toHaveAccessibleDescription(new RegExp(message))
  })

  it('ties a username error to its field, keeping the help text', async () => {
    setUsernameMock.mockResolvedValueOnce({ error: 'Username unavailable' })
    const { user } = renderFirstRun()
    const username = screen.getByLabelText('Username')
    await user.type(username, 'x')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText(USERNAME_TAKEN)

    expect(username).toHaveAttribute('aria-invalid', 'true')
    expect(username).toHaveAccessibleDescription(/Your profile link is/)
    expect(username).toHaveAccessibleDescription(new RegExp(USERNAME_TAKEN))
    expectUnmarked(screen.getByLabelText('Name'))
  })

  it('ties the hours-order error to both times', async () => {
    const { user } = renderFirstRun({ wakeMinutes: 1380, sleepMinutes: 420 })
    await toStep2(user)
    await user.click(screen.getByRole('button', { name: 'Next' }))

    for (const label of ["I'm usually up", 'I wind down']) {
      const field = screen.getByLabelText(label)
      expect(field).toHaveAttribute('aria-invalid', 'true')
      expect(field).toHaveAccessibleDescription(ORDER)
    }
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('marks no field when saving the hours fails', async () => {
    saveCalendarPrefsMock.mockResolvedValueOnce({ error: 'nope' })
    const { user } = renderFirstRun()
    await toStep2(user)
    await changeWake(user)
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByText('Could not save your hours. Try again.')
    expectUnmarked(screen.getByLabelText("I'm usually up"), screen.getByLabelText('I wind down'))
  })

  it('marks no field when finishing fails', async () => {
    completeFirstRunMock.mockResolvedValueOnce({ error: 'nope' })
    const { user } = renderFirstRun()
    await user.click(screen.getByRole('button', { name: 'Skip setup' }))
    await screen.findByText("Couldn't finish setup. Try again.")
    expectUnmarked(screen.getByLabelText('Username'), screen.getByLabelText('Name'))
  })
})

describe('FirstRun initial for a name that starts with an emoji', () => {
  it('draws the whole emoji', () => {
    renderFirstRun({ profile: { ...PROPS.profile, name: '👍🏽 Sam', image: null } })
    expect(screen.getByText('👍🏽')).toBeInTheDocument()
  })
})

describe('FirstRun: buttons while saving', () => {
  it('keeps focus on a refused Next and ignores a repeat press', async () => {
    let settle: (result: unknown) => void = () => undefined
    setUsernameMock.mockReturnValue(new Promise((resolve) => (settle = resolve)))
    const { user } = renderFirstRun()
    await user.type(screen.getByLabelText('Username'), 'x')
    const next = screen.getByRole('button', { name: 'Next' })

    await user.click(next)
    await waitFor(() => expect(next).toHaveAttribute('aria-disabled', 'true'))
    expect(screen.getByRole('button', { name: 'Skip setup' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    await user.keyboard('{Enter}')
    expect(next).toBeEnabled()
    expect(next).toHaveFocus()
    expect(setUsernameMock).toHaveBeenCalledTimes(1)

    await act(async () => settle({ error: 'username_taken' }))
    await waitFor(() => expect(next).not.toHaveAttribute('aria-disabled'))
    expect(next).toHaveFocus()
  })
})

describe('FirstRun: focus once it is finished', () => {
  const inMain = (show: boolean): React.JSX.Element => (
    <main tabIndex={0}>
      <button type="button">Menu</button>
      {show && <FirstRun {...PROPS} />}
    </main>
  )

  async function skip(): Promise<ReturnType<typeof render>> {
    const view = render(inMain(true))
    await userEvent.click(screen.getByRole('button', { name: 'Skip setup' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    return view
  }

  it('goes to the main content when the step it was on is replaced', async () => {
    const view = await skip()

    view.rerender(inMain(false))

    expect(screen.getByRole('main')).toHaveFocus()
  })

  it('never changes the main content, focused or not', async () => {
    const view = await skip()
    const main = screen.getByRole('main')
    const attributes = (): readonly string[] => Array.from(main.attributes, (a) => a.name + a.value)
    const before = attributes()

    view.rerender(inMain(false))
    expect(main).toHaveFocus()
    expect(attributes()).toEqual(before)
    await userEvent.tab()

    expect(main).not.toHaveFocus()
    expect(attributes()).toEqual(before)
  })

  it('leaves focus the person has moved', async () => {
    const view = await skip()
    screen.getByRole('button', { name: 'Menu' }).focus()

    view.rerender(inMain(false))

    expect(screen.getByRole('button', { name: 'Menu' })).toHaveFocus()
  })

  it('moves nothing when it is left without finishing', () => {
    const view = render(inMain(true))

    view.rerender(inMain(false))

    expect(document.body).toHaveFocus()
  })
})
