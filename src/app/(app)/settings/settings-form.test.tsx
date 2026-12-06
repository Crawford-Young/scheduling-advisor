import { render, screen, act, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsForm } from './settings-form'
import * as calendarActions from '@/server/actions/calendar-prefs'
import * as profileActions from '@/server/actions/profile'

vi.mock('@/server/actions/calendar-prefs', () => ({ setCalendarWindow: vi.fn() }))
vi.mock('@/server/actions/profile', () => ({ updateProfile: vi.fn(), setUsername: vi.fn() }))

const mockRefresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }))

const mockToastSuccess = vi.hoisted(() => vi.fn())
// StaggerReveal's motion animations reject with AbortError when happy-dom
// cancels them after a test; the reveal is presentation only.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { success: mockToastSuccess },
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
  initialWakeMinutes: 540,
  initialSleepMinutes: 1020,
  initialUse24h: false,
  initialDayOverrides: {},
  initialTtlDays: null,
  initialDefaultVisibility: 'private',
  initialShareDetailsByDefault: false,
} as const

const CALENDAR_PAYLOAD = {
  workingHoursStart: 540,
  workingHoursEnd: 1020,
  use24h: false,
  dayOverrides: {},
  ttlDays: null,
  defaultVisibility: 'private',
  shareDetailsByDefault: false,
} as const

const PROFILE_ERROR = 'Could not save profile — try again.'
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
  vi.mocked(calendarActions.setCalendarWindow).mockReset()
  vi.mocked(profileActions.updateProfile).mockReset()
  vi.mocked(profileActions.setUsername).mockReset()
  mockRefresh.mockReset()
  mockToastSuccess.mockReset()
})

afterEach(() => {
  document.documentElement.className = ''
})

describe('SettingsForm layout', () => {
  it('titles its sections Profile and Calendar, with the given children after them', () => {
    renderForm({ children: <section aria-label="Extra">extra</section> })
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(['Profile', 'Calendar'])
    const calendar = screen.getByRole('heading', { name: 'Calendar' })
    const extra = screen.getByRole('region', { name: 'Extra' })
    expect(calendar.compareDocumentPosition(extra) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps the section anchors other pages link to', () => {
    renderForm()
    expect(document.getElementById('profile')).toHaveAttribute('aria-labelledby')
    expect(document.getElementById('calendar')).toHaveAttribute('aria-labelledby')
  })

  // The fixed Cy fab (bottom-6, 56px) ends 80px above the viewport; main's
  // p-4 gives 16px, so 64px under the last row keeps its button tappable.
  it('leaves room under the last section for the floating Cy button', () => {
    renderForm({ children: <section aria-label="Extra">extra</section> })
    expect(screen.getByRole('region', { name: 'Extra' }).parentElement).toHaveClass('pb-16')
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
    vi.mocked(profileActions.updateProfile).mockResolvedValueOnce(undefined)
    renderForm()
    await user.type(screen.getByLabelText('Bio'), '!')
    await save(user)
    expect(profileActions.updateProfile).toHaveBeenCalledWith({
      name: 'Ada Lovelace',
      bio: 'Hello!',
    })
    expect(profileActions.setUsername).not.toHaveBeenCalled()
    expect(calendarActions.setCalendarWindow).not.toHaveBeenCalled()
  })

  it('on success toasts "Settings saved.", refreshes the route and hides the bar', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockResolvedValueOnce(undefined)
    vi.mocked(profileActions.setUsername).mockResolvedValueOnce({ data: null } as never)
    vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await user.type(screen.getByLabelText('Username'), 'x')
    await user.click(screen.getByLabelText('24-hour time'))
    await save(user)
    expect(profileActions.setUsername).toHaveBeenCalledWith('adax')
    expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
      ...CALENDAR_PAYLOAD,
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
    vi.mocked(profileActions.updateProfile).mockResolvedValueOnce(undefined)
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await save(user)
    expect(bar()).toBeNull()
    expect(document.activeElement).toHaveAttribute('data-settings-form')
  })

  it('does not take focus on first render', () => {
    renderForm()
    expect(document.body).toHaveFocus()
  })

  it('clears the old error while a retry runs and re-announces a repeated failure', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockRejectedValueOnce(new Error('down'))
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await save(user)
    const first = within(bar()!).getByRole('alert')
    let fail: (e: Error) => void = () => undefined
    vi.mocked(profileActions.updateProfile).mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        fail = reject
      }),
    )
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => fail(new Error('down')))
    const second = within(bar()!).getByRole('alert')
    expect(second).toHaveTextContent(PROFILE_ERROR)
    expect(second).not.toBe(first)
  })

  it('says "Saving…" and disables Save while the save runs', async () => {
    const user = userEvent.setup()
    let finish: () => void = () => undefined
    vi.mocked(profileActions.updateProfile).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    await act(async () => finish())
    expect(bar()).toBeNull()
  })

  it('shows a profile failure in the bar and keeps the change', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockRejectedValueOnce(new Error('down'))
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await save(user)
    const alert = within(bar()!).getByRole('alert')
    expect(alert).toHaveTextContent(PROFILE_ERROR)
    expect(alert).toHaveClass('text-destructive-text')
    expect(screen.getByLabelText('Name')).toHaveValue('Ada Lovelace!')
    expect(mockRefresh).not.toHaveBeenCalled()
    expect(mockToastSuccess).not.toHaveBeenCalled()
  })

  it('clears the errors on the next edit', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockRejectedValueOnce(new Error('down'))
    renderForm()
    await user.type(screen.getByLabelText('Name'), '!')
    await save(user)
    await user.type(screen.getByLabelText('Name'), '!')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps what saved when another part fails, and retries only the failed part', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.updateProfile).mockResolvedValueOnce(undefined)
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
    expect(profileActions.updateProfile).toHaveBeenCalledTimes(1)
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

  it('shows the fallback copy when setUsername throws', async () => {
    const user = userEvent.setup()
    vi.mocked(profileActions.setUsername).mockRejectedValueOnce(new Error('down'))
    renderForm()
    await user.type(screen.getByLabelText('Username'), 'x')
    await save(user)
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(
      'Could not save username — try again.',
    )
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

  it.each([
    [{ error: 'invalid' }, 'a refused'],
    [new Error('down'), 'a thrown'],
  ])('shows the calendar failure for %s save', async (outcome, kind) => {
    const user = userEvent.setup()
    if (kind === 'a thrown') {
      vi.mocked(calendarActions.setCalendarWindow).mockRejectedValueOnce(outcome)
    } else {
      vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce(outcome as never)
    }
    renderForm()
    await user.click(screen.getByLabelText('24-hour time'))
    await save(user)
    expect(within(bar()!).getByRole('alert')).toHaveTextContent(CALENDAR_ERROR)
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
  it('shows the day as one range button, "9:00 AM – 5:00 PM"', () => {
    renderForm()
    expect(screen.getByRole('button', { name: 'Day, 9:00 AM – 5:00 PM' })).toBeInTheDocument()
  })

  it('switches the range to 24-hour time with the 24-hour switch', async () => {
    const user = userEvent.setup()
    renderForm()
    await user.click(screen.getByLabelText('24-hour time'))
    expect(screen.getByRole('button', { name: 'Day, 09:00 – 17:00' })).toBeInTheDocument()
  })

  it('shows a 1439-minute sleep as 23:59', () => {
    renderForm({ initialUse24h: true, initialSleepMinutes: 1439 })
    expect(screen.getByRole('button', { name: 'Day, 09:00 – 23:59' })).toBeInTheDocument()
  })

  it('edits wake in the range popover and saves workingHoursStart 390', async () => {
    const user = userEvent.setup()
    vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
    renderForm()
    await openRange(user, /^Day,/)
    const wakeHour = screen.getByLabelText('Wake hour')
    await user.clear(wakeHour)
    await user.type(wakeHour, '6{Enter}')
    const wakeMinute = screen.getByLabelText('Wake minute')
    await user.clear(wakeMinute)
    await user.type(wakeMinute, '30{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
      ...CALENDAR_PAYLOAD,
      workingHoursStart: 390,
    })
  })

  it('edits sleep in the range popover', async () => {
    const user = userEvent.setup()
    vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
    renderForm({ initialUse24h: true })
    await openRange(user, /^Day,/)
    const sleepHour = screen.getByLabelText('Sleep hour')
    await user.clear(sleepHour)
    await user.type(sleepHour, '22{Enter}')
    await user.keyboard('{Escape}')
    await save(user)
    expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
      ...CALENDAR_PAYLOAD,
      use24h: true,
      workingHoursEnd: 1320,
    })
  })

  describe('weekday overrides', () => {
    function pill(day: string): HTMLElement {
      return within(screen.getByRole('group', { name: 'Different hours on' })).getByRole('button', {
        name: day,
      })
    }

    it('offers one pill per weekday, named in full, none pressed', () => {
      renderForm()
      const group = screen.getByRole('group', { name: 'Different hours on' })
      const pills = within(group).getAllByRole('button')
      expect(pills.map((p) => p.getAttribute('aria-label'))).toEqual([...WEEKDAYS])
      pills.forEach((p) => expect(p).toHaveAttribute('aria-pressed', 'false'))
    })

    it('makes each pill at least 44px square, wrapping instead of shrinking', () => {
      renderForm()
      const group = screen.getByRole('group', { name: 'Different hours on' })
      expect(group).toHaveClass('flex', 'flex-wrap')
      expect(pill('Monday')).toHaveClass('h-11', 'min-w-11')
    })

    it('pressing a day adds its own range row, seeded from the daily range', async () => {
      const user = userEvent.setup()
      renderForm()
      expect(screen.queryByRole('button', { name: /^Monday,/ })).toBeNull()
      await user.click(pill('Monday'))
      expect(pill('Monday')).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: 'Monday, 9:00 AM – 5:00 PM' })).toBeInTheDocument()
    })

    it('saves only the pressed day, with its edited hours', async () => {
      const user = userEvent.setup()
      vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
      renderForm({ initialUse24h: true })
      await user.click(pill('Monday'))
      await openRange(user, /^Monday,/)
      const wakeHour = screen.getByLabelText('Wake hour')
      await user.clear(wakeHour)
      await user.type(wakeHour, '7{Enter}')
      const sleepHour = screen.getByLabelText('Sleep hour')
      await user.clear(sleepHour)
      await user.type(sleepHour, '20{Enter}')
      await user.keyboard('{Escape}')
      await save(user)
      expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
        ...CALENDAR_PAYLOAD,
        use24h: true,
        dayOverrides: { '1': { wake: 420, sleep: 1200 } },
      })
    })

    it('clamps a migrated 1440-minute override sleep to 23:59', () => {
      renderForm({
        initialUse24h: true,
        initialDayOverrides: { '1': { wake: 360, sleep: 1440 } },
      })
      expect(pill('Monday')).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: 'Monday, 06:00 – 23:59' })).toBeInTheDocument()
    })

    it('unpressing a saved day omits it from the save', async () => {
      const user = userEvent.setup()
      vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
      renderForm({
        initialDayOverrides: {
          '1': { wake: 360, sleep: 1200 },
          '3': { wake: 420, sleep: 1260 },
        },
      })
      await user.click(pill('Monday'))
      expect(screen.queryByRole('button', { name: /^Monday,/ })).toBeNull()
      await save(user)
      expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
        ...CALENDAR_PAYLOAD,
        dayOverrides: { '3': { wake: 420, sleep: 1260 } },
      })
    })

    it('pressing then unpressing a day leaves nothing to save', async () => {
      const user = userEvent.setup()
      renderForm()
      await user.click(pill('Friday'))
      await user.click(pill('Friday'))
      expect(bar()).toBeNull()
    })
  })

  describe('auto-delete', () => {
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
      vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
      renderForm()
      await user.click(screen.getByLabelText('Auto-delete events'))
      expect(screen.getByLabelText('Delete after (days)')).toHaveValue(30)
      await save(user)
      expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
        ...CALENDAR_PAYLOAD,
        ttlDays: 30,
      })
    })

    it('saves an edited day count', async () => {
      const user = userEvent.setup()
      vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
      renderForm()
      await user.click(screen.getByLabelText('Auto-delete events'))
      const daysGroup = screen.getByLabelText('Delete after (days)').closest('div') as HTMLElement
      await user.click(within(daysGroup).getByRole('button', { name: 'Increment' }))
      await save(user)
      expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
        ...CALENDAR_PAYLOAD,
        ttlDays: 31,
      })
    })

    it('turning it off saves ttlDays null', async () => {
      const user = userEvent.setup()
      vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
      renderForm({ initialTtlDays: 45 })
      await user.click(screen.getByLabelText('Auto-delete events'))
      expect(screen.queryByLabelText('Delete after (days)')).toBeNull()
      await save(user)
      expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith(CALENDAR_PAYLOAD)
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
      vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
      renderForm()
      await selectOption(user, 'Default visibility', 'Friends')
      await save(user)
      expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
        ...CALENDAR_PAYLOAD,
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
      vi.mocked(calendarActions.setCalendarWindow).mockResolvedValueOnce({ data: null } as never)
      renderForm()
      await user.click(screen.getByRole('switch', { name: NAME }))
      await save(user)
      expect(calendarActions.setCalendarWindow).toHaveBeenCalledWith({
        ...CALENDAR_PAYLOAD,
        shareDetailsByDefault: true,
      })
    })
  })
})

describe('accessibility', () => {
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

  it('has no axe violations with a range popover open', async () => {
    const user = userEvent.setup()
    renderForm()
    await openRange(user, /^Day,/)
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
})
