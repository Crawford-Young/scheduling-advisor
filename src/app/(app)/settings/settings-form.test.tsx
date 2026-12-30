import { fireEvent, render, screen, act, within } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsForm } from './settings-form'
import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { SIGNED_OUT_NOTICE } from '@/lib/signed-out-notice'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import * as calendarActions from '@/server/actions/calendar-prefs'
import * as profileActions from '@/server/actions/profile'
import * as dayRatingActions from '@/server/actions/day-ratings'
import * as timeZoneActions from '@/server/actions/time-zone'

vi.mock('@/server/actions/calendar-prefs', () => ({ saveCalendarPrefs: vi.fn() }))
vi.mock('@/server/actions/profile', () => ({ saveProfile: vi.fn(), setUsername: vi.fn() }))
vi.mock('@/server/actions/day-ratings', () => ({ setBirthYear: vi.fn() }))
vi.mock('@/server/actions/time-zone', () => ({ setTimeZone: vi.fn() }))

const mockRefresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: mockRefresh }),
}))

const mockToastSuccess = vi.hoisted(() => vi.fn())
const mockToastError = vi.hoisted(() => vi.fn())
// StaggerReveal's motion animations reject with AbortError when happy-dom
// cancels them after a test; the reveal is presentation only.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { success: mockToastSuccess, error: mockToastError },
  StaggerReveal: ({
    children,
    className,
  }: {
    readonly children: React.ReactNode
    readonly className?: string
  }) => <div className={className}>{children}</div>,
}))

// Radix Select relies on pointer-capture + scrollIntoView DOM APIs happy-dom
// does not implement (mirrors src/components/forms/event-form-dialog.test.tsx).
beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

// 540 = 09:00, 1020 = 17:00 (minutes since midnight).
const DEFAULTS = {
  initialName: 'Ada Lovelace',
  initialBio: 'Hello',
  initialUsername: 'ada',
  initialBirthYear: null,
  initialMassUnit: 'kg',
  initialDistanceUnit: 'km',
  initialWakeMinutes: 540,
  initialSleepMinutes: 1020,
  initialUse24h: false,
  initialDayOverrides: {},
  initialTtlDays: null,
  initialDefaultVisibility: 'private',
  initialShareDetailsByDefault: false,
  initialTimeZone: 'UTC',
  timeZoneOptions: ['America/New_York', 'Asia/Kolkata', 'Europe/Paris', 'UTC'],
} as const

type StoredCalendar = Extract<
  Awaited<ReturnType<typeof calendarActions.saveCalendarPrefs>>,
  { readonly data: unknown }
>['data']
type StoredProfile = Awaited<ReturnType<typeof profileActions.saveProfile>>

// What the server holds: `renderForm` fills it from the page's props, a save
// merges its input in and answers with the whole of it, and a test changes it
// directly to stand for a change made on another page.
let storedCalendar: StoredCalendar
let storedProfile: StoredProfile

const CALENDAR_ERROR = 'Could not save calendar settings — try again.'
const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const

type Props = React.ComponentProps<typeof SettingsForm>

// AppShell's <main> is the scroll container the page renders into.
function renderForm(props: Partial<Props> = {}): ReturnType<typeof render> {
  const page: Props = { ...DEFAULTS, ...props }
  storedCalendar = {
    id: 'cp-1',
    userId: 'user-1',
    workingHoursStart: page.initialWakeMinutes,
    workingHoursEnd: page.initialSleepMinutes,
    maxDailyTaskMinutes: 120,
    dayOverrides: page.initialDayOverrides,
    use24h: page.initialUse24h,
    ttlDays: page.initialTtlDays,
    defaultVisibility: page.initialDefaultVisibility,
    shareDetailsByDefault: page.initialShareDetailsByDefault,
    sharingSetupAt: null,
    remindersEnabled: false,
    updatedAt: new Date('2026-12-01T00:00:00Z'),
  }
  storedProfile = {
    name: page.initialName,
    bio: page.initialBio,
    massUnit: page.initialMassUnit,
    distanceUnit: page.initialDistanceUnit,
  }
  return render(
    <main>
      <SettingsForm {...DEFAULTS} {...props} />
    </main>,
  )
}

function bar(): HTMLElement | null {
  return screen.queryByRole('group', { name: 'Unsaved changes' })
}

async function save(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await act(async () => {
    await user.click(screen.getByRole('button', { name: 'Save' }))
  })
}

async function openRange(
  user: ReturnType<typeof userEvent.setup>,
  name: RegExp,
): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name }))
  return screen.findByRole('dialog')
}

/** Opens a Radix Select combobox and clicks the option with the given text. */
async function selectOption(
  user: ReturnType<typeof userEvent.setup>,
  comboboxName: string,
  optionText: string,
): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: comboboxName }))
  const listbox = await screen.findByRole('listbox')
  await user.click(within(listbox).getByText(optionText))
}

beforeEach(() => {
  vi.mocked(calendarActions.saveCalendarPrefs)
    .mockReset()
    .mockImplementation(async (input) => {
      storedCalendar = { ...storedCalendar, ...(input as Partial<StoredCalendar>) }
      return { data: storedCalendar }
    })
  vi.mocked(profileActions.saveProfile)
    .mockReset()
    .mockImplementation(async (input) => {
      storedProfile = { ...storedProfile, ...input }
      return storedProfile
    })
  vi.mocked(profileActions.setUsername).mockReset()
  vi.mocked(dayRatingActions.setBirthYear).mockReset()
  vi.mocked(timeZoneActions.setTimeZone).mockReset()
  mockRefresh.mockReset()
  mockToastSuccess.mockReset()
  mockToastError.mockReset()
})

afterEach(() => {
  document.documentElement.className = ''
})

describe('SettingsForm layout', () => {
  it('titles its sections Profile, Calendar and Day overrides, with the children after', () => {
    renderForm({ children: <section aria-label="Extra">extra</section> })
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(['Profile', 'Calendar', 'Day overrides'])
    const overrides = screen.getByRole('heading', { name: 'Day overrides' })
    const extra = screen.getByRole('region', { name: 'Extra' })
    expect(overrides.compareDocumentPosition(extra) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps the section anchors other pages link to', () => {
    renderForm()
    expect(document.getElementById('profile')).toHaveAttribute('aria-labelledby')
    expect(document.getElementById('calendar')).toHaveAttribute('aria-labelledby')
    expect(document.getElementById('day-overrides')).toHaveAttribute('aria-labelledby')
  })

  // The (app) shell pads every page's end for the fixed Cy fab (`md:pb-24`),
  // so a page-level clearance would only stack a second gap on top.
  it('leaves clearing the floating Cy button to the app shell', () => {
    renderForm({ children: <section aria-label="Extra">extra</section> })
    expect(screen.getByRole('region', { name: 'Extra' }).parentElement).not.toHaveClass('pb-16')
  })

  it('wraps no section in a card', () => {
    const { container } = renderForm()
    // The library Card's surface: rounded-xl border bg-card shadow.
    expect(container.querySelector('.bg-card')).toBeNull()
    expect(container.querySelector('.rounded-xl')).toBeNull()
  })
})

describe('the save bar', () => {
  it('is absent while nothing has changed', () => {
    renderForm()
    expect(bar()).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('appears with Save first and Discard after it once a field changes', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    const buttons = within(bar()!).getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['Save', 'Discard'])
  })

  it('keeps the Cy fab clearance above itself from md', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    // The bar cancels the shell's md:pb-24 and the fab lifts above the bar,
    // so the 96px moves above the bar or the fab covers the last row.
    expect(bar()).toHaveClass('mt-6', 'md:mt-24')
  })

  it('sits after every section, outside the staggered reveal', async () => {
    const user = userEvent.setup()
    renderForm({ children: <section aria-label="Extra">extra</section> })
    await user.type(screen.getByLabelText('Name'), '!')
    const extra = screen.getByRole('region', { name: 'Extra' })
    expect(extra.compareDocumentPosition(bar()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(extra.parentElement?.contains(bar())).toBe(false)
  })

  it('goes away again when the change is undone by hand', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await user.type(screen.getByLabelText('Name'), '{Backspace}')
    expect(bar()).toBeNull()
  })

  it('Discard restores every field and hides the bar', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await user.click(screen.getByLabelText('24-hour time'))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.getByLabelText('Name')).toHaveValue('Ada Lovelace')
    expect(screen.getByLabelText('24-hour time')).not.toBeChecked()
    expect(bar()).toBeNull()
  })

  it('saves only the parts that changed', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Bio'), '!')
    await save(user)
    expect(profileActions.saveProfile).toHaveBeenCalledExactlyOnceWith({ bio: 'Hello!' })
    expect(profileActions.setUsername).not.toHaveBeenCalled()
    expect(calendarActions.saveCalendarPrefs).not.toHaveBeenCalled()
  })

  // cybond-specs#39: the unit selects ride the profile save.
  it('saves a changed weight unit with the profile, and nothing else', async () => {
    const user = userEvent.setup()
    renderForm({ initialDistanceUnit: 'mi' })
    await selectOption(user, 'Weight unit', 'Pounds (lb)')
    expect(bar()).not.toBeNull()
    await save(user)
    expect(profileActions.saveProfile).toHaveBeenCalledExactlyOnceWith({ massUnit: 'lb' })
    expect(profileActions.setUsername).not.toHaveBeenCalled()
    expect(calendarActions.saveCalendarPrefs).not.toHaveBeenCalled()
    expect(bar()).toBeNull()
  })

  it('on success toasts "Settings saved.", refreshes the route and hides the bar', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ data: null } as never)
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await user.type(screen.getByLabelText('Username'), 'x')
    await user.click(screen.getByLabelText('24-hour time'))
    await save(user)
    expect(profileActions.setUsername).toHaveBeenCalledWith('adax')
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      use24h: true,
    })
    expect(mockToastSuccess).toHaveBeenCalledWith('Settings saved.')
    expect(mockRefresh).toHaveBeenCalledTimes(1)
    expect(bar()).toBeNull()
  })

  it('moves focus into the form when Discard removes the bar', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(bar()).toBeNull()
    expect(document.body).not.toHaveFocus()
    expect(document.activeElement).toHaveAttribute('data-settings-form')
  })

  it('moves focus into the form when a successful Save removes the bar', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await save(user)
    expect(bar()).toBeNull()
    expect(document.activeElement).toHaveAttribute('data-settings-form')
  })

  it('scrolls a field reached by Tab into view, but not one that is clicked', async () => {
    const user = userEvent.setup()
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    renderForm()
    const name = screen.getByRole('textbox', { name: 'Name' })
    await user.click(name)
    await user.keyboard('a')
    expect(scroll).not.toHaveBeenCalled()
    await user.tab()
    await user.tab({ shift: true })
    expect(name).toHaveFocus()
    expect(scroll.mock.contexts.at(-1)).toBe(name)
    expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest' })
    scroll.mockRestore()
  })

  it('names the container it falls back to', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await save(user)
    expect(screen.getByRole('group', { name: 'Settings' })).toHaveFocus()
  })

  it.each(['Save', 'Discard'])(
    'returns a keyboard press of %s to the field last changed',
    async (name) => {
      const user = userEvent.setup()
      renderForm()
      await user.type(screen.getByLabelText('Name'), '!')
      act(() => screen.getByRole('button', { name }).focus())
      await user.keyboard('{Enter}')
      expect(bar()).toBeNull()
      expect(screen.getByLabelText('Name')).toHaveFocus()
    },
  )

  describe('after a key press returned focus to a switch', () => {
    async function discardByKey(keys: string): Promise<{ user: UserEvent; toggle: HTMLElement }> {
      const user = userEvent.setup()
      renderForm()
      const toggle = screen.getByRole('switch', { name: '24-hour time' })
      const before = toggle.getAttribute('aria-checked')
      act(() => toggle.focus())
      await user.keyboard(' ')
      expect(toggle).not.toHaveAttribute('aria-checked', before)
      act(() => screen.getByRole('button', { name: 'Discard' }).focus())
      await user.keyboard(keys)
      expect(toggle).toHaveAttribute('aria-checked', before)
      expect(toggle).toHaveFocus()
      expect(bar()).toBeNull()
      return { user, toggle }
    }

    afterEach(() => {
      vi.useRealTimers()
    })

    it.each([
      ['Enter', '{Enter}{Enter}'],
      ['Space', '  '],
      ['a held Enter', '{Enter>5/}'],
    ])('ignores the rest of a double press: %s', async (_name, keys) => {
      await discardByKey(keys)
    })

    it('ignores a held key after that moment, and takes a new press', async () => {
      const { user, toggle } = await discardByKey('{Enter}')
      const before = toggle.getAttribute('aria-checked')
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 })
      // False: the press was prevented, so the browser makes no click of it.
      expect(fireEvent.keyDown(toggle, { key: 'Enter', repeat: true })).toBe(false)
      await user.keyboard('{Enter}')
      expect(toggle).not.toHaveAttribute('aria-checked', before)
    })
  })

  it('still types into a text field at once', async () => {
    const user = userEvent.setup()
    renderForm()
    const name = screen.getByLabelText('Name')
    await user.type(name, '!')
    act(() => screen.getByRole('button', { name: 'Discard' }).focus())
    await user.keyboard('{Enter} b')
    expect((name as HTMLInputElement).value.endsWith(' b')).toBe(true)
  })

  it('does not take focus on first render', () => {
    renderForm()
    expect(document.body).toHaveFocus()
  })

  it('clears the old error while a retry runs and re-announces a repeated failure', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ error: 'Username unavailable' })
    renderForm()
    await user.type(screen.getByLabelText('Username'), 'x')
    await save(user)
    const first = within(bar()!).getByRole('alert')
    let answer: (value: { error: string }) => void = () => undefined
    vi.mocked(profileActions.setUsername).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => answer({ error: 'Username unavailable' }))
    const second = within(bar()!).getByRole('alert')
    expect(second).toHaveTextContent("That username isn't available.")
    expect(second).not.toBe(first)
  })

  it('says "Saving…" and disables Save while the save runs', async () => {
    const user = userEvent.setup()
    let finish: () => void = () => undefined
    renderForm()
    vi.mocked(profileActions.saveProfile).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ ...storedProfile, name: 'Ada Lovelace!' })
      }),
    )
    await user.type(screen.getByLabelText('Name'), '!')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    const saving = screen.getByRole('button', { name: 'Saving…' })
    // Not `disabled`, which would drop the focus of whoever pressed it.
    expect(saving).toHaveAttribute('aria-disabled', 'true')
    expect(saving).toBeEnabled()
    expect(saving).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveAttribute('aria-disabled', 'true')
    await act(async () => finish())
    expect(bar()).toBeNull()
  })

  it('clears the errors on the next edit', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ error: 'Username unavailable' })
    renderForm()
    await user.type(screen.getByLabelText('Username'), 'x')
    await save(user)
    await user.type(screen.getByLabelText('Username'), 'x')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  const unanswered = (): Promise<never> => Promise.reject(new Error('Failed to fetch'))
  const nameEdit = async (user: UserEvent): Promise<void> => {
    await user.type(screen.getByLabelText('Name'), '!')
  }

  it.each<[string, () => void, (user: UserEvent) => Promise<void>]>([
    [
      'the profile call got no answer',
      () => vi.mocked(profileActions.saveProfile).mockImplementationOnce(unanswered),
      nameEdit,
    ],
    [
      'the username call got no answer',
      () => vi.mocked(profileActions.setUsername).mockImplementationOnce(unanswered),
      async (user) => user.type(screen.getByLabelText('Username'), 'x'),
    ],
    [
      'the birth year call got no answer',
      () => vi.mocked(dayRatingActions.setBirthYear).mockImplementationOnce(unanswered),
      async (user) => user.type(screen.getByLabelText('Birth year'), '1990'),
    ],
    [
      'the birth year write failed',
      () =>
        vi
          .mocked(dayRatingActions.setBirthYear)
          .mockResolvedValueOnce({ error: 'Failed to save birth year' }),
      async (user) => user.type(screen.getByLabelText('Birth year'), '1990'),
    ],
    [
      'the calendar call got no answer',
      () => vi.mocked(calendarActions.saveCalendarPrefs).mockImplementationOnce(unanswered),
      async (user) => user.click(screen.getByLabelText('24-hour time')),
    ],
    [
      'the time zone call got no answer',
      () => vi.mocked(timeZoneActions.setTimeZone).mockImplementationOnce(unanswered),
      async (user) => selectOption(user, 'Time zone', 'Asia/Kolkata'),
    ],
  ])('asks for a reload when %s', async (_case, fail, change) => {
    const user = userEvent.setup()
    fail()
    renderForm()
    await change(user)
    await save(user)

    expect(within(bar()!).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    expect(within(bar()!).getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'true')
    expect(mockToastSuccess).not.toHaveBeenCalled()
  })

  it('keeps what was typed and sends nothing more until a reload', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.saveProfile).mockImplementationOnce(unanswered)
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ error: 'Username unavailable' })
    renderForm()
    await nameEdit(user)
    await user.type(screen.getByLabelText('Username'), 'x')
    await save(user)

    // One line for the whole press, not the other call's refusal as well.
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    expect(screen.getByLabelText('Name')).toHaveValue('Ada Lovelace!')
    await save(user)
    screen.getByRole('button', { name: 'Save' }).focus()
    await user.keyboard('{Enter}')

    // Neither a further edit nor Discard brings Save back.
    await nameEdit(user)
    await save(user)
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    await nameEdit(user)
    await save(user)

    expect(within(bar()!).getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    expect(profileActions.saveProfile).toHaveBeenCalledTimes(1)
    expect(profileActions.setUsername).toHaveBeenCalledTimes(1)
  })

  it('keeps what saved when another part fails, and retries only the failed part', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername)
      .mockResolvedValueOnce({ error: 'Username unavailable' })
      .mockResolvedValueOnce({ data: null } as never)
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await user.type(screen.getByLabelText('Username'), 'x')
    await save(user)
    expect(mockRefresh).toHaveBeenCalledTimes(1)
    expect(mockToastSuccess).not.toHaveBeenCalled()
    expect(within(bar()!).getByRole('alert')).toHaveTextContent("That username isn't available.")
    await save(user)
    expect(profileActions.saveProfile).toHaveBeenCalledTimes(1)
    expect(profileActions.setUsername).toHaveBeenCalledTimes(2)
    expect(mockToastSuccess).toHaveBeenCalledWith('Settings saved.')
  })

  it.each([
    [{ error: 'Too many requests' }, 'Too many attempts — wait a moment and try again.'],
    [{ error: 'Rename limit reached' }, 'You can only change your username once every'],
    [
      { error: { formErrors: ['too short'], fieldErrors: {} } },
      '3–20 characters: lowercase letters, numbers, underscores only.',
    ],
    [{ error: 'something else' }, 'Could not save username — try again.'],
  ])('maps a refused username %j to its copy', async (result, copy) => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce(result as never)
    renderForm()
    await user.type(screen.getByLabelText('Username'), 'x')
    await save(user)
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(copy)
  })

  it('marks the username field invalid and points it at its error', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ error: 'Username unavailable' })
    renderForm()
    const input = screen.getByLabelText('Username')
    expect(input).not.toHaveAttribute('aria-invalid')
    await user.type(input, 'x')
    await save(user)
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAccessibleDescription(expect.stringContaining("isn't available"))
  })

  it('sends a too-short username to the server rather than gating it', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({
      error: { formErrors: ['too short'], fieldErrors: {} },
    } as never)
    renderForm()
    await user.clear(screen.getByLabelText('Username'))
    await user.type(screen.getByLabelText('Username'), 'a')
    await save(user)
    expect(profileActions.setUsername).toHaveBeenCalledWith('a')
  })

  it('shows the calendar failure for a refused save', async () => {
    const user = userEvent.setup()
    vi.mocked(calendarActions.saveCalendarPrefs).mockResolvedValueOnce({
      error: 'invalid',
    } as never)
    renderForm()
    await user.click(screen.getByLabelText('24-hour time'))
    await save(user)
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(CALENDAR_ERROR)
    expect(mockRefresh).not.toHaveBeenCalled()
  })
})

// Each save names only the settings changed on this page, then takes up what is
// stored for the ones it left alone.
describe('a setting changed on another page since this one loaded', () => {
  const SHARE_DETAILS = 'Share event details with people who can see the event'

  it('sends only the calendar setting changed here', async () => {
    const user = userEvent.setup()
    renderForm({ initialTtlDays: 7, initialDefaultVisibility: 'friends' })
    await user.click(screen.getByLabelText('24-hour time'))
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledExactlyOnceWith({ use24h: true })
  })

  it('shows the stored value of every calendar setting left alone, with nothing to save', async () => {
    const user = userEvent.setup()
    renderForm({
      initialTtlDays: 7,
      initialDefaultVisibility: 'friends',
      initialShareDetailsByDefault: true,
    })
    storedCalendar = {
      ...storedCalendar,
      workingHoursStart: 480,
      workingHoursEnd: 1440,
      dayOverrides: { '1': { wake: 360, sleep: 1200 } },
      ttlDays: null,
      defaultVisibility: 'private',
      shareDetailsByDefault: false,
    }
    await user.click(screen.getByLabelText('24-hour time'))
    await save(user)
    expect(screen.getByLabelText('24-hour time')).toBeChecked()
    expect(screen.getByRole('button', { name: 'Default hours, 08:00 – 00:00' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Monday, 06:00 – 20:00' })).toBeVisible()
    expect(screen.getByLabelText('Auto-delete events')).not.toBeChecked()
    expect(screen.getByRole('combobox', { name: 'Default visibility' })).toHaveTextContent(
      'Private',
    )
    expect(screen.getByLabelText(SHARE_DETAILS)).not.toBeChecked()
    expect(bar()).toBeNull()
  })

  it('saves the choice made here over the one made there', async () => {
    const user = userEvent.setup()
    renderForm({ initialDefaultVisibility: 'friends' })
    storedCalendar = { ...storedCalendar, defaultVisibility: 'busy' }
    await selectOption(user, 'Default visibility', 'Public')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledExactlyOnceWith({
      defaultVisibility: 'public',
    })
    expect(screen.getByRole('combobox', { name: 'Default visibility' })).toHaveTextContent('Public')
  })

  it('shows the stored profile fields left alone', async () => {
    const user = userEvent.setup()
    renderForm()
    storedProfile = { ...storedProfile, bio: null, massUnit: 'lb', distanceUnit: 'mi' }
    await user.type(screen.getByLabelText('Name'), '!')
    await save(user)
    expect(profileActions.saveProfile).toHaveBeenCalledExactlyOnceWith({ name: 'Ada Lovelace!' })
    expect(screen.getByLabelText('Name')).toHaveValue('Ada Lovelace!')
    expect(screen.getByLabelText('Bio')).toHaveValue('')
    expect(screen.getByRole('combobox', { name: 'Weight unit' })).toHaveTextContent('lb')
    expect(screen.getByRole('combobox', { name: 'Distance unit' })).toHaveTextContent('mi')
    expect(bar()).toBeNull()
  })

  it('shows an account without a name as an empty field after a bio save', async () => {
    const user = userEvent.setup()
    renderForm({ initialName: '' })
    storedProfile = { ...storedProfile, name: null }
    await user.type(screen.getByLabelText('Bio'), '!')
    await save(user)
    expect(screen.getByLabelText('Name')).toHaveValue('')
    expect(bar()).toBeNull()
  })

  it('keeps an unsaved username when the profile saves and the username does not', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ error: 'Username unavailable' })
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await user.type(screen.getByLabelText('Username'), 'x')
    await save(user)
    expect(screen.getByLabelText('Username')).toHaveValue('adax')
    expect(bar()).not.toBeNull()
  })

  it('keeps the number of days on screen for turning auto-delete back on', async () => {
    const user = userEvent.setup()
    renderForm({ initialTtlDays: 7 })
    await user.click(screen.getByLabelText('Auto-delete events'))
    await save(user)
    await user.click(screen.getByLabelText('Auto-delete events'))
    expect(screen.getByLabelText('Delete after (days)')).toHaveValue(7)
  })
})

describe('a setting edited while a save is on its way', () => {
  /** Holds the calendar save open; the returned call answers it with the stored row. */
  function holdCalendarSave(): () => Promise<void> {
    let answer: () => void = () => undefined
    vi.mocked(calendarActions.saveCalendarPrefs).mockImplementationOnce(
      (input) =>
        new Promise((resolve) => {
          answer = () =>
            resolve({ data: { ...storedCalendar, ...(input as Partial<StoredCalendar>) } })
        }),
    )
    return () => act(async () => answer())
  }

  it('keeps the edits, takes up the rest, and sends only the edits next', async () => {
    const user = userEvent.setup()
    const answer = holdCalendarSave()
    renderForm({ initialDefaultVisibility: 'friends' })
    storedCalendar = { ...storedCalendar, shareDetailsByDefault: true }
    await user.click(screen.getByLabelText('24-hour time'))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await user.click(screen.getByLabelText('24-hour time'))
    await selectOption(user, 'Default visibility', 'Public')
    await answer()
    expect(screen.getByLabelText('24-hour time')).not.toBeChecked()
    expect(screen.getByRole('combobox', { name: 'Default visibility' })).toHaveTextContent('Public')
    expect(
      screen.getByLabelText('Share event details with people who can see the event'),
    ).toBeChecked()
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenLastCalledWith({
      use24h: false,
      defaultVisibility: 'public',
    })
  })

  it('keeps edited auto-delete days as one choice with the switch above them', async () => {
    const user = userEvent.setup()
    const answer = holdCalendarSave()
    renderForm({ initialTtlDays: 7 })
    storedCalendar = { ...storedCalendar, ttlDays: null }
    await user.click(screen.getByLabelText('24-hour time'))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    const days = screen.getByLabelText('Delete after (days)').closest('div') as HTMLElement
    await user.click(within(days).getByRole('button', { name: 'Increment' }))
    await answer()
    expect(screen.getByLabelText('Auto-delete events')).toBeChecked()
    expect(screen.getByLabelText('Delete after (days)')).toHaveValue(8)
    expect(bar()).not.toBeNull()
  })

  it('keeps a name typed on while the last one saves', async () => {
    const user = userEvent.setup()
    let answer: () => void = () => undefined
    renderForm()
    vi.mocked(profileActions.saveProfile).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = () => resolve({ ...storedProfile, name: 'Ada Lovelace!' })
      }),
    )
    await user.type(screen.getByLabelText('Name'), '!')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await user.type(screen.getByLabelText('Name'), '?')
    await act(async () => answer())
    expect(screen.getByLabelText('Name')).toHaveValue('Ada Lovelace!?')
    expect(bar()).not.toBeNull()
  })
})

// cybond-specs#34: the birth year rides the one Save, through setBirthYear.
describe('Birth year', () => {
  const BIRTH_YEAR_ERROR = 'Could not save birth year — try again.'
  // The allowed range moves with the clock; pin it.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('starts from the saved year', () => {
    renderForm({ initialBirthYear: 1990 })
    expect(screen.getByLabelText('Birth year')).toHaveValue('1990')
  })

  it('saves a typed year alone through setBirthYear, then toasts and refreshes', async () => {
    const user = userEvent.setup()
    vi.mocked(dayRatingActions.setBirthYear).mockResolvedValueOnce({ data: { birthYear: 1990 } })
    renderForm()
    await user.type(screen.getByLabelText('Birth year'), '1990')
    await save(user)
    expect(dayRatingActions.setBirthYear).toHaveBeenCalledWith(1990)
    expect(profileActions.saveProfile).not.toHaveBeenCalled()
    expect(profileActions.setUsername).not.toHaveBeenCalled()
    expect(calendarActions.saveCalendarPrefs).not.toHaveBeenCalled()
    expect(mockToastSuccess).toHaveBeenCalledWith('Settings saved.')
    expect(mockRefresh).toHaveBeenCalledTimes(1)
    expect(bar()).toBeNull()
  })

  it('Clear then Save sends null', async () => {
    const user = userEvent.setup()
    vi.mocked(dayRatingActions.setBirthYear).mockResolvedValueOnce({ data: { birthYear: null } })
    renderForm({ initialBirthYear: 1990 })
    await user.click(screen.getByRole('button', { name: 'Clear birth year' }))
    expect(screen.getByLabelText('Birth year')).toHaveValue('')
    await save(user)
    expect(dayRatingActions.setBirthYear).toHaveBeenCalledWith(null)
    expect(bar()).toBeNull()
  })

  it('Discard brings the saved year back', async () => {
    const user = userEvent.setup()
    renderForm({ initialBirthYear: 1990 })
    await user.click(screen.getByRole('button', { name: 'Clear birth year' }))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.getByLabelText('Birth year')).toHaveValue('1990')
    expect(bar()).toBeNull()
  })

  it('refuses a year out of range on the client, naming the range, and saves the rest', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    const input = screen.getByLabelText('Birth year')
    await user.type(input, '2020')
    await save(user)
    expect(dayRatingActions.setBirthYear).not.toHaveBeenCalled()
    expect(profileActions.saveProfile).toHaveBeenCalledTimes(1)
    expect(within(bar()!).getByRole('alert')).toHaveTextContent('Enter a year from 1906 to 2013.')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAccessibleDescription(
      expect.stringContaining('Enter a year from 1906 to 2013.'),
    )
    expect(mockToastSuccess).not.toHaveBeenCalled()
  })

  it('shows a refused save in the bar and keeps the year', async () => {
    const user = userEvent.setup()
    vi.mocked(dayRatingActions.setBirthYear).mockResolvedValueOnce({ error: 'Too many requests' })
    renderForm()
    await user.type(screen.getByLabelText('Birth year'), '1990')
    await save(user)
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(BIRTH_YEAR_ERROR)
    expect(screen.getByLabelText('Birth year')).toHaveValue('1990')
    expect(mockRefresh).not.toHaveBeenCalled()
  })
})

describe('Profile fields', () => {
  it('renders the name, bio and username, with the bio count', () => {
    renderForm()
    expect(screen.getByLabelText('Name')).toHaveValue('Ada Lovelace')
    expect(screen.getByLabelText('Bio')).toHaveValue('Hello')
    expect(screen.getByLabelText('Username')).toHaveValue('ada')
    expect(screen.getByText('5/280')).toBeInTheDocument()
  })

  it('counts the bio as it is typed', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.type(screen.getByLabelText('Bio'), ' there')
    expect(screen.getByText('11/280')).toBeInTheDocument()
  })

  it('sanitizes typed usernames — lowercase, valid characters only', async () => {
    const user = userEvent.setup()
    renderForm({ initialUsername: '' })
    await user.type(screen.getByLabelText('Username'), 'Ada Lo-ve')
    expect(screen.getByLabelText('Username')).toHaveValue('adalove')
  })

  it('links the public profile from the saved username, not the draft', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ data: null } as never)
    renderForm()
    await user.type(screen.getByLabelText('Username'), 'x')
    expect(screen.getByRole('link', { name: 'View public profile' })).toHaveAttribute(
      'href',
      '/u/ada',
    )
    await save(user)
    expect(screen.getByRole('link', { name: 'View public profile' })).toHaveAttribute(
      'href',
      '/u/adax',
    )
  })
})

describe('Calendar fields', () => {
  it('shows the default hours as one range button, "9:00 AM – 5:00 PM"', () => {
    renderForm()
    expect(
      screen.getByRole('button', { name: 'Default hours, 9:00 AM – 5:00 PM' }),
    ).toBeInTheDocument()
  })

  it('switches the range to 24-hour time with the 24-hour switch', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.click(screen.getByLabelText('24-hour time'))
    expect(screen.getByRole('button', { name: 'Default hours, 09:00 – 17:00' })).toBeInTheDocument()
  })

  it('shows a 1439-minute sleep as 23:59', () => {
    renderForm({ initialUse24h: true, initialSleepMinutes: 1439 })
    expect(screen.getByRole('button', { name: 'Default hours, 09:00 – 23:59' })).toBeInTheDocument()
  })

  it('keeps a midnight end when only the wake time changes', async () => {
    const user = userEvent.setup()
    renderForm({ initialUse24h: true, initialSleepMinutes: 1440 })
    await openRange(user, /^Default hours, 09:00 – 00:00$/)
    const wakeHour = screen.getByLabelText('Wake hour')
    await user.clear(wakeHour)
    await user.type(wakeHour, '6{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      workingHoursStart: 360,
      workingHoursEnd: 1440,
    })
  })

  it('saves a sleep time of 00:00 as the end of the day', async () => {
    const user = userEvent.setup()
    renderForm({ initialUse24h: true })
    await openRange(user, /^Default hours,/)
    const sleepHour = screen.getByLabelText('Sleep hour')
    await user.clear(sleepHour)
    await user.type(sleepHour, '0{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      workingHoursStart: 540,
      workingHoursEnd: 1440,
    })
  })

  it('edits wake in the range popover and saves workingHoursStart 390', async () => {
    const user = userEvent.setup()
    renderForm()
    await openRange(user, /^Default hours,/)
    const wakeHour = screen.getByLabelText('Wake hour')
    await user.clear(wakeHour)
    await user.type(wakeHour, '6{Enter}')
    const wakeMinute = screen.getByLabelText('Wake minute')
    await user.clear(wakeMinute)
    await user.type(wakeMinute, '30{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      workingHoursStart: 390,
      workingHoursEnd: 1020,
    })
  })

  it('edits sleep in the range popover', async () => {
    const user = userEvent.setup()
    renderForm({ initialUse24h: true })
    await openRange(user, /^Default hours,/)
    const sleepHour = screen.getByLabelText('Sleep hour')
    await user.clear(sleepHour)
    await user.type(sleepHour, '22{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      workingHoursStart: 540,
      workingHoursEnd: 1320,
    })
  })

  it('asks for a name when it was cleared, and sends no profile until there is one', async () => {
    const user = userEvent.setup()
    renderForm()
    const name = screen.getByLabelText('Name')
    await user.clear(name)
    await user.type(name, '   ')
    await save(user)
    expect(profileActions.saveProfile).not.toHaveBeenCalled()
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(
      'Your name can’t be blank. Your name, bio and units aren’t saved yet.',
    )

    await user.type(name, 'Ada')
    await save(user)
    expect(profileActions.saveProfile).toHaveBeenCalledOnce()
    expect(bar()).toBeNull()
  })

  it('saves another field for someone who has no name yet', async () => {
    const user = userEvent.setup()
    renderForm({ initialName: '' })
    await user.type(screen.getByLabelText('Bio'), 'Runner')
    await save(user)
    expect(profileActions.saveProfile).toHaveBeenCalledOnce()
    expect(bar()).toBeNull()
  })

  it('sends no calendar setting while default Sleep is before Wake; the rest still saves', async () => {
    const user = userEvent.setup()
    renderForm({ initialUse24h: true })
    await user.type(screen.getByLabelText('Name'), ' B')
    await openRange(user, /^Default hours,/)
    const sleepHour = screen.getByLabelText('Sleep hour')
    await user.clear(sleepHour)
    await user.type(sleepHour, '7{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).not.toHaveBeenCalled()
    expect(profileActions.saveProfile).toHaveBeenCalledOnce()
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(
      'Default hours: pick a Sleep time after Wake, midnight at the latest. Your calendar settings aren’t saved yet.',
    )

    await openRange(user, /^Default hours,/)
    const again = screen.getByLabelText('Sleep hour')
    await user.clear(again)
    await user.type(again, '22{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      workingHoursStart: 540,
      workingHoursEnd: 1320,
    })
    expect(profileActions.saveProfile).toHaveBeenCalledOnce()
    expect(bar()).toBeNull()
  })

  it('describes the default hours as the ones days without an override use', () => {
    renderForm()
    const calendar = screen.getByRole('region', { name: 'Calendar' })
    expect(within(calendar).getByText('Wake to sleep on days without an override')).toBeVisible()
  })

  describe('auto-delete', () => {
    it('describes the sweep by its real rule, never as one-off events only (#285)', () => {
      renderForm()
      const calendar = screen.getByRole('region', { name: 'Calendar' })
      expect(
        within(calendar).getByText(
          "A pending event with an end time is deleted this many days after it ends, unless it is tracked, fixed or an active goal's done event.",
        ),
      ).toBeVisible()
      // An untracked series' occurrences are swept too.
      expect(within(calendar).queryByText(/one-off/i)).toBeNull()
    })

    it('is off with no days field when initialTtlDays is null', () => {
      renderForm()
      expect(screen.getByLabelText('Auto-delete events')).not.toBeChecked()
      expect(screen.queryByLabelText('Delete after (days)')).toBeNull()
    })

    it('is on and seeds the days field when initialTtlDays is set', () => {
      renderForm({ initialTtlDays: 45 })
      expect(screen.getByLabelText('Auto-delete events')).toBeChecked()
      expect(screen.getByLabelText('Delete after (days)')).toHaveValue(45)
    })

    it('turning it on saves the default 30 days', async () => {
      const user = userEvent.setup()
      renderForm()
      await user.click(screen.getByLabelText('Auto-delete events'))
      expect(screen.getByLabelText('Delete after (days)')).toHaveValue(30)
      await save(user)
      expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
        ttlDays: 30,
      })
    })

    it('saves an edited day count', async () => {
      const user = userEvent.setup()
      renderForm()
      await user.click(screen.getByLabelText('Auto-delete events'))
      const daysGroup = screen.getByLabelText('Delete after (days)').closest('div') as HTMLElement
      await user.click(within(daysGroup).getByRole('button', { name: 'Increment' }))
      await save(user)
      expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
        ttlDays: 31,
      })
    })

    it('turning it off saves ttlDays null', async () => {
      const user = userEvent.setup()
      renderForm({ initialTtlDays: 45 })
      await user.click(screen.getByLabelText('Auto-delete events'))
      expect(screen.queryByLabelText('Delete after (days)')).toBeNull()
      await save(user)
      expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({ ttlDays: null })
    })
  })

  describe('default visibility', () => {
    it('is seeded from initialDefaultVisibility, with its help line', () => {
      renderForm({ initialDefaultVisibility: 'busy' })
      expect(screen.getByRole('combobox', { name: 'Default visibility' })).toHaveTextContent(
        'Busy (time only)',
      )
      expect(screen.getByText('New events start with this visibility')).toBeInTheDocument()
    })

    it('saves the chosen visibility', async () => {
      const user = userEvent.setup()
      renderForm()
      await selectOption(user, 'Default visibility', 'Friends')
      await save(user)
      expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
        defaultVisibility: 'friends',
      })
    })
  })

  describe('share event details', () => {
    const NAME = 'Share event details with people who can see the event'

    it('is off from initialShareDetailsByDefault=false, described by its help line', () => {
      renderForm()
      const toggle = screen.getByRole('switch', { name: NAME })
      expect(toggle).toHaveAttribute('aria-checked', 'false')
      expect(toggle).toHaveAccessibleDescription(
        'Location, description and detail blocks start hidden from other people unless this is on.',
      )
    })

    it('turning it on saves shareDetailsByDefault true', async () => {
      const user = userEvent.setup()
      renderForm()
      await user.click(screen.getByRole('switch', { name: NAME }))
      await save(user)
      expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
        shareDetailsByDefault: true,
      })
    })
  })
})

describe('Day overrides section', () => {
  const EXPLANATION =
    'Use different wake and sleep hours on specific days. Days without an override use your default hours.'

  function section(): HTMLElement {
    return screen.getByRole('region', { name: 'Day overrides' })
  }

  function overrideList(): HTMLElement {
    return within(section()).getByRole('list', { name: 'Day overrides' })
  }

  function listedDays(): string[] {
    return within(overrideList())
      .getAllByRole('listitem')
      .map((item) => within(item).getByText(/day$/).textContent ?? '')
  }

  async function addDay(user: ReturnType<typeof userEvent.setup>, day: string): Promise<void> {
    await selectOption(user, 'Add a day', day)
  }

  it('says what an override does, in its own section and not in Calendar', () => {
    renderForm()
    expect(within(section()).getByText(EXPLANATION)).toBeVisible()
    expect(section()).toHaveAccessibleDescription(EXPLANATION)
    const calendar = screen.getByRole('region', { name: 'Calendar' })
    expect(within(calendar).queryByRole('combobox', { name: 'Add a day' })).toBeNull()
    expect(within(calendar).queryByRole('group', { name: 'Different hours on' })).toBeNull()
  })

  it('with no overrides says so, offers every weekday to add and no Clear all', async () => {
    const user = userEvent.setup()
    renderForm()
    expect(within(section()).getByText('No overrides yet.')).toBeVisible()
    expect(within(section()).queryByRole('list')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Clear all overrides' })).toBeNull()
    await user.click(screen.getByRole('combobox', { name: 'Add a day' }))
    const options = within(await screen.findByRole('listbox')).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual([...WEEKDAYS])
  })

  it('lists saved overrides Sunday-first, each with its hours and its own Clear', () => {
    renderForm({
      initialDayOverrides: {
        '3': { wake: 420, sleep: 1260 },
        '1': { wake: 360, sleep: 1200 },
      },
    })
    expect(listedDays()).toEqual(['Monday', 'Wednesday'])
    const monday = within(overrideList()).getAllByRole('listitem')[0]!
    expect(within(monday).getByRole('button', { name: 'Monday, 6:00 AM – 8:00 PM' })).toBeVisible()
    expect(within(monday).getByRole('button', { name: 'Clear Monday' })).toHaveTextContent('Clear')
    expect(within(section()).queryByText('No overrides yet.')).toBeNull()
  })

  it('gives a day’s hours and Clear their own wrapping line on phones', () => {
    renderForm({ initialDayOverrides: { '1': { wake: 360, sleep: 1200 } } })
    const trailing = screen.getByRole('button', { name: 'Clear Monday' }).parentElement!
    expect(trailing).toHaveClass('flex', 'flex-wrap')
    expect(trailing.parentElement).toHaveClass('max-md:w-full')
  })

  it('adding a day lists it with the default hours and drops it from the add options', async () => {
    const user = userEvent.setup()
    renderForm()
    await addDay(user, 'Monday')
    expect(listedDays()).toEqual(['Monday'])
    expect(screen.getByRole('button', { name: 'Monday, 9:00 AM – 5:00 PM' })).toBeVisible()
    expect(bar()).not.toBeNull()
    await user.click(screen.getByRole('combobox', { name: 'Add a day' }))
    const options = within(await screen.findByRole('listbox')).getAllByRole('option')
    expect(options.map((o) => o.textContent)).not.toContain('Monday')
    expect(options).toHaveLength(WEEKDAYS.length - 1)
  })

  it('sends no calendar setting while an override has Sleep before Wake, and names its day', async () => {
    const user = userEvent.setup()
    renderForm({ initialUse24h: true })
    await addDay(user, 'Monday')
    await openRange(user, /^Monday,/)
    const sleepHour = screen.getByLabelText('Sleep hour')
    await user.clear(sleepHour)
    await user.type(sleepHour, '7{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).not.toHaveBeenCalled()
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(
      /^Monday: pick a Sleep time after Wake/,
    )

    await openRange(user, /^Monday,/)
    const again = screen.getByLabelText('Sleep hour')
    await user.clear(again)
    await user.type(again, '18{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledOnce()
  })

  it('saves only the added day, with its edited hours', async () => {
    const user = userEvent.setup()
    renderForm({ initialUse24h: true })
    await addDay(user, 'Monday')
    await openRange(user, /^Monday,/)
    const wakeHour = screen.getByLabelText('Wake hour')
    await user.clear(wakeHour)
    await user.type(wakeHour, '7{Enter}')
    const sleepHour = screen.getByLabelText('Sleep hour')
    await user.clear(sleepHour)
    await user.type(sleepHour, '20{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      dayOverrides: { '1': { wake: 420, sleep: 1200 } },
    })
  })

  it('shows a day that ends at midnight as 00:00, and keeps it as another day is added', async () => {
    const user = userEvent.setup()
    renderForm({
      initialUse24h: true,
      initialSleepMinutes: 1380,
      initialDayOverrides: { '1': { wake: 360, sleep: 1440 } },
    })
    expect(screen.getByRole('button', { name: 'Monday, 06:00 – 00:00' })).toBeVisible()
    await addDay(user, 'Tuesday')
    await openRange(user, /^Tuesday,/)
    const sleepHour = screen.getByLabelText('Sleep hour')
    await user.clear(sleepHour)
    await user.type(sleepHour, '0{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      dayOverrides: { '1': { wake: 360, sleep: 1440 }, '2': { wake: 540, sleep: 1440 } },
    })
  })

  it('Clear on a row removes just that day from the list and the save', async () => {
    const user = userEvent.setup()
    renderForm({
      initialDayOverrides: {
        '1': { wake: 360, sleep: 1200 },
        '3': { wake: 420, sleep: 1260 },
      },
    })
    await user.click(screen.getByRole('button', { name: 'Clear Monday' }))
    expect(listedDays()).toEqual(['Wednesday'])
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      dayOverrides: { '3': { wake: 420, sleep: 1260 } },
    })
  })

  it('Clear and Clear all move focus to the picker instead of dropping it on the body', async () => {
    const user = userEvent.setup()
    renderForm({
      initialDayOverrides: {
        '1': { wake: 360, sleep: 1200 },
        '3': { wake: 420, sleep: 1260 },
      },
    })
    await user.click(screen.getByRole('button', { name: 'Clear Monday' }))
    expect(screen.getByRole('combobox', { name: 'Add a day' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Clear all overrides' }))
    expect(screen.getByRole('combobox', { name: 'Add a day' })).toHaveFocus()
  })

  it('Clear on a fully overridden week brings the picker back and focuses it', async () => {
    const user = userEvent.setup()
    const all = Object.fromEntries(
      ['0', '1', '2', '3', '4', '5', '6'].map((k) => [k, { wake: 420, sleep: 1380 }]),
    )
    renderForm({ initialDayOverrides: all })
    expect(screen.queryByRole('combobox', { name: 'Add a day' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Clear Sunday' }))
    expect(screen.getByRole('combobox', { name: 'Add a day' })).toHaveFocus()
  })

  it('adding the seventh day focuses the list, and editing a row at six days leaves focus alone', async () => {
    const user = userEvent.setup()
    const six = Object.fromEntries(
      ['0', '1', '2', '3', '4', '5'].map((k) => [k, { wake: 420, sleep: 1380 }]),
    )
    renderForm({ initialDayOverrides: six, initialUse24h: true })
    await openRange(user, /^Sunday,/)
    const wakeHour = screen.getByLabelText('Wake hour')
    await user.clear(wakeHour)
    await user.type(wakeHour, '8')
    await user.tab()
    expect(screen.getByRole('combobox', { name: 'Add a day' })).not.toHaveFocus()
    await user.keyboard('{Escape}')
    await addDay(user, 'Saturday')
    expect(screen.queryByRole('combobox', { name: 'Add a day' })).toBeNull()
    expect(overrideList()).toHaveFocus()
  })

  it('Clear all removes every override and saves none', async () => {
    const user = userEvent.setup()
    renderForm({
      initialDayOverrides: {
        '0': { wake: 600, sleep: 1380 },
        '6': { wake: 600, sleep: 1380 },
      },
    })
    await user.click(screen.getByRole('button', { name: 'Clear all overrides' }))
    expect(within(section()).getByText('No overrides yet.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Clear all overrides' })).toBeNull()
    await save(user)
    expect(calendarActions.saveCalendarPrefs).toHaveBeenCalledWith({
      dayOverrides: {},
    })
  })

  it('Discard brings back overrides cleared with Clear all', async () => {
    const user = userEvent.setup()
    renderForm({ initialDayOverrides: { '2': { wake: 480, sleep: 1200 } } })
    await user.click(screen.getByRole('button', { name: 'Clear all overrides' }))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(listedDays()).toEqual(['Tuesday'])
  })

  it('adding then clearing a day leaves nothing to save', async () => {
    const user = userEvent.setup()
    renderForm()
    await addDay(user, 'Friday')
    await user.click(screen.getByRole('button', { name: 'Clear Friday' }))
    expect(bar()).toBeNull()
  })

  it('hides Add a day once every weekday has an override', () => {
    const all = Object.fromEntries(
      WEEKDAYS.map((_, index) => [String(index), { wake: 480, sleep: 1200 }]),
    )
    renderForm({ initialDayOverrides: all })
    expect(listedDays()).toEqual([...WEEKDAYS])
    expect(screen.queryByRole('combobox', { name: 'Add a day' })).toBeNull()
  })

  it('gives Add a day, each Clear and Clear all a 44px-tall target', () => {
    renderForm({ initialDayOverrides: { '1': { wake: 360, sleep: 1200 } } })
    expect(screen.getByRole('combobox', { name: 'Add a day' })).toHaveClass('h-11')
    expect(screen.getByRole('button', { name: 'Clear Monday' })).toHaveClass('h-11')
    expect(screen.getByRole('button', { name: 'Clear all overrides' })).toHaveClass('h-11')
  })
})

// #362: the stored zone the MCP reads, changed through the one sticky Save.
describe('time zone', () => {
  const TIME_ZONE_ERROR = 'Could not save time zone — try again.'

  it('shows the stored zone, readable, with a line on what it is for', () => {
    renderForm({ initialTimeZone: 'America/New_York' })
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent(
      'America/New York',
    )
    expect(screen.getByText(/Connected apps read your days in this zone/)).toBeInTheDocument()
    expect(bar()).toBeNull()
  })

  it('saves a picked zone through its own action alone, then refreshes', async () => {
    const user = userEvent.setup()
    vi.mocked(timeZoneActions.setTimeZone).mockResolvedValueOnce({
      data: { timeZone: 'Europe/Paris' },
    })
    renderForm()
    await selectOption(user, 'Time zone', 'Europe/Paris')
    expect(bar()).not.toBeNull()
    await save(user)
    expect(timeZoneActions.setTimeZone).toHaveBeenCalledExactlyOnceWith({
      timeZone: 'Europe/Paris',
    })
    expect(calendarActions.saveCalendarPrefs).not.toHaveBeenCalled()
    expect(profileActions.saveProfile).not.toHaveBeenCalled()
    expect(mockToastSuccess).toHaveBeenCalledWith('Settings saved.')
    expect(mockRefresh).toHaveBeenCalledTimes(1)
    expect(bar()).toBeNull()
  })

  it('keeps the bar and names the failure when the action refuses', async () => {
    const user = userEvent.setup()
    vi.mocked(timeZoneActions.setTimeZone).mockResolvedValueOnce({ error: 'Unauthorized' })
    renderForm()
    await selectOption(user, 'Time zone', 'Asia/Kolkata')
    await save(user)
    expect(screen.getByRole('alert')).toHaveTextContent(TIME_ZONE_ERROR)
    expect(mockToastSuccess).not.toHaveBeenCalled()
    expect(bar()).not.toBeNull()
  })

  // The unset default and a chosen UTC both read as UTC; only a choice is saved
  // as one, so picking UTC over the unset default is a change (#362).
  it('shows an unset zone as UTC, and picking UTC saves it as a choice', async () => {
    const user = userEvent.setup()
    vi.mocked(timeZoneActions.setTimeZone).mockResolvedValueOnce({
      data: { timeZone: 'Etc/UTC' },
    })
    renderForm({ initialTimeZone: '' })
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('UTC')
    expect(bar()).toBeNull()
    await selectOption(user, 'Time zone', 'UTC')
    expect(bar()).not.toBeNull()
    await save(user)
    expect(timeZoneActions.setTimeZone).toHaveBeenCalledExactlyOnceWith({ timeZone: 'UTC' })
    expect(bar()).toBeNull()
  })

  it('Discard puts an unset zone back', async () => {
    const user = userEvent.setup()
    renderForm({ initialTimeZone: '' })
    await selectOption(user, 'Time zone', 'Europe/Paris')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('UTC')
    expect(bar()).toBeNull()
  })

  // When /settings is the first signed-in page, the capture writes after the
  // page read the stored zone, and its revalidate re-renders the page (#369).
  it('takes up a zone the page re-renders with, while the select is untouched', () => {
    const { rerender } = renderForm({ initialTimeZone: '' })
    rerender(
      <main>
        <SettingsForm {...DEFAULTS} initialTimeZone="Europe/Paris" />
      </main>,
    )
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('Europe/Paris')
    expect(bar()).toBeNull()
  })

  it('keeps a pick made before the re-render, and saves it against the new zone', async () => {
    const user = userEvent.setup()
    vi.mocked(timeZoneActions.setTimeZone).mockResolvedValueOnce({
      data: { timeZone: 'Asia/Kolkata' },
    })
    const { rerender } = renderForm({ initialTimeZone: '' })
    await selectOption(user, 'Time zone', 'Asia/Kolkata')
    rerender(
      <main>
        <SettingsForm {...DEFAULTS} initialTimeZone="Europe/Paris" />
      </main>,
    )
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('Asia/Kolkata')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('Europe/Paris')
    await selectOption(user, 'Time zone', 'Asia/Kolkata')
    await save(user)
    expect(timeZoneActions.setTimeZone).toHaveBeenCalledExactlyOnceWith({
      timeZone: 'Asia/Kolkata',
    })
  })

  it('keeps a zone taken up mid-save when the save was of another field', async () => {
    const user = userEvent.setup()
    let resolveProfile: () => void = () => {}
    vi.mocked(profileActions.saveProfile).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveProfile = () => resolve({ ...storedProfile, name: 'Ada Lovelace!' })
      }),
    )
    const { rerender } = renderForm({ initialTimeZone: '' })
    await user.type(screen.getByLabelText('Name'), '!')
    await save(user)
    rerender(
      <main>
        <SettingsForm {...DEFAULTS} initialTimeZone="Europe/Paris" />
      </main>,
    )
    await act(async () => {
      resolveProfile()
    })
    expect(bar()).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('Europe/Paris')
    expect(timeZoneActions.setTimeZone).not.toHaveBeenCalled()
  })

  it('Discard puts the stored zone back', async () => {
    const user = userEvent.setup()
    renderForm()
    await selectOption(user, 'Time zone', 'Europe/Paris')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('UTC')
    expect(timeZoneActions.setTimeZone).not.toHaveBeenCalled()
  })
})

describe('accessibility', () => {
  // The list itself: while it is open, Radix's modal Select aria-hides the
  // page behind it and adds focus guards, which axe flags in happy-dom for
  // every Radix overlay (see details-a11y.test.tsx). The closed control is in
  // the whole-page checks above.
  it('has no axe violations in either theme in the open time zone list', async () => {
    const user = userEvent.setup()
    renderForm({ initialTimeZone: 'America/New_York' })
    await user.click(screen.getByRole('combobox', { name: 'Time zone' }))
    const listbox = await screen.findByRole('listbox')
    expect(within(listbox).getByRole('option', { name: 'America/New York' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(listbox)).toHaveNoViolations()
    }
  })

  it('has no axe violations in either theme with a time zone save error', async () => {
    const user = userEvent.setup()
    vi.mocked(timeZoneActions.setTimeZone).mockResolvedValueOnce({ error: 'Unauthorized' })
    renderForm()
    await selectOption(user, 'Time zone', 'Europe/Paris')
    await save(user)
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })

  it('has no axe violations in either theme with an error in the bar', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ error: 'Username unavailable' })
    renderForm({ initialDayOverrides: { '2': { wake: 480, sleep: 1200 } } })
    await user.type(screen.getByLabelText('Username'), 'x')
    await save(user)
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })

  it('has no axe violations in either theme with no day overrides', async () => {
    renderForm()
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })

  it('has no axe violations with a range popover open', async () => {
    const user = userEvent.setup()
    renderForm()
    await openRange(user, /^Default hours,/)
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
})

describe('a save refused because the session ended', () => {
  it.each([
    ['Name', profileActions.saveProfile],
    ['Username', profileActions.setUsername],
  ] as const)('shows only the signed-out notice for %s', async (label, action) => {
    const user = userEvent.setup()
    vi.mocked(action).mockRejectedValueOnce(new Error(SIGNED_OUT_ACTION_MESSAGE))
    renderForm()
    await user.type(screen.getByLabelText(label), 'x')
    await save(user)
    expect(mockToastError).toHaveBeenCalledWith(SIGNED_OUT_NOTICE, expect.anything())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mockToastSuccess).not.toHaveBeenCalled()
    // The change is kept, to save again after signing in.
    expect(bar()).not.toBeNull()
  })

  it('shows only the notice for the time zone', async () => {
    const user = userEvent.setup()
    vi.mocked(timeZoneActions.setTimeZone).mockRejectedValueOnce(
      new Error(SIGNED_OUT_ACTION_MESSAGE),
    )
    renderForm()
    await selectOption(user, 'Time zone', 'Asia/Kolkata')
    await save(user)
    expect(mockToastError).toHaveBeenCalledWith(SIGNED_OUT_NOTICE, expect.anything())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mockToastSuccess).not.toHaveBeenCalled()
    expect(bar()).not.toBeNull()
  })

  // The action ids of an earlier build's saves are unknown to this one.
  it.each([
    ['profile', profileActions.saveProfile, 'Name'],
    ['calendar', calendarActions.saveCalendarPrefs, '24-hour time'],
  ] as const)('shows only the updated notice for an unknown %s save', async (_, action, label) => {
    const user = userEvent.setup()
    vi.mocked(action).mockRejectedValueOnce(
      new UnrecognizedActionError('Server Action "abc" was not found on the server.'),
    )
    renderForm()
    const field = screen.getByLabelText(label)
    await (label === 'Name' ? user.type(field, 'x') : user.click(field))
    await save(user)
    expect(mockToastError).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(bar()).not.toBeNull()
  })

  it('shows only the updated notice when the time zone save comes from an older build', async () => {
    const user = userEvent.setup()
    vi.mocked(timeZoneActions.setTimeZone).mockRejectedValueOnce(
      new UnrecognizedActionError('Server Action "abc" was not found on the server.'),
    )
    renderForm()
    await selectOption(user, 'Time zone', 'Asia/Kolkata')
    await save(user)
    expect(mockToastError).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mockToastSuccess).not.toHaveBeenCalled()
    expect(bar()).not.toBeNull()
  })
})

describe('the time zone list', () => {
  it('is no taller than the room the popup has, so it scrolls', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.click(screen.getByRole('combobox', { name: 'Time zone' }))
    expect(await screen.findByRole('listbox')).toHaveClass(
      'max-h-[var(--radix-select-content-available-height)]',
    )
  })
})

describe('Day overrides before the page is running', () => {
  const overrides = { initialDayOverrides: { '1': { wake: 480, sleep: 1320 } } }
  const NAMES = ['Clear Monday', 'Clear all overrides']

  it('holds Clear and Clear all', () => {
    const container = document.createElement('div')
    container.innerHTML = renderToString(<SettingsForm {...DEFAULTS} {...overrides} />)

    for (const name of NAMES) {
      expect(container.querySelector(`button[aria-label="${name}"]`)).toHaveAttribute(
        'aria-disabled',
        'true',
      )
    }
  })

  it('releases them once running', () => {
    renderForm(overrides)

    for (const name of NAMES) {
      expect(screen.getByRole('button', { name })).not.toHaveAttribute('aria-disabled')
    }
  })
})

describe('SettingsForm — unsaved changes are announced', () => {
  it('fills a region that was already there when the bar appears, and empties it after', async () => {
    const user = userEvent.setup()
    renderForm()
    const region = screen
      .getAllByRole('status')
      .find((node) => node.hasAttribute('data-unsaved-announcer'))!
    expect(region).toBeEmptyDOMElement()
    await user.type(screen.getByDisplayValue('Ada Lovelace'), ' B')
    expect(bar()).not.toBeNull()
    expect(region).toHaveTextContent('You have unsaved changes.')
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(region).toBeEmptyDOMElement()
  })
})
