import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'

const { fetchOpenedCount } = vi.hoisted(() => ({ fetchOpenedCount: vi.fn() }))
vi.mock('@/lib/opened-count', () => ({ fetchOpenedCount }))

import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

// A series edit that shares more than the series did asks what happens to its
// upcoming sessions. The form has no confirm dialog, so it asks beside Save, for
// as long as its fields open the series up, and sends the answer with them.

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

const LINE = 'Also show upcoming sessions to anyone who can open your profile?'
const LINE_TEST_ID = 'upcoming-sharing'
const SERIES_ID = 'series-1'
const KEPT = '3 occurrences are kept.'
const SERIES: Partial<EventFormValues> = {
  title: 'Run',
  startAt: '2025-06-15T09:00:00.000Z',
  endAt: '2025-06-15T10:00:00.000Z',
  visibility: 'friends',
  locationVisible: false,
  descriptionVisible: false,
  details: [
    { id: 'n1', kind: 'note', text: 'Room 4', shared: false },
    { id: 'l1', kind: 'link', label: 'Call', url: 'https://meet.example.com', shared: true },
  ],
  recurrence: { freq: 'weekly', weekdays: [1, 3] },
}

type User = ReturnType<typeof userEvent.setup>

function open(
  over: Partial<EventFormValues> = {},
  props: Partial<EventFormDialogProps> = {},
): User {
  render(
    <EventFormDialog
      open
      mode="edit"
      onOpenChange={vi.fn()}
      onSubmit={vi.fn()}
      initialValues={{ ...SERIES, ...over }}
      {...props}
    />,
  )
  return userEvent.setup()
}

async function pickLevel(user: User, option: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: 'Visibility' }))
  await user.click(within(await screen.findByRole('listbox')).getByText(option))
}

async function press(user: User, name: string): Promise<void> {
  await user.click(screen.getByRole('button', { name }))
}

function saveDescription(): readonly string[] {
  const ids = screen.getByRole('button', { name: 'Save' }).getAttribute('aria-describedby') ?? ''
  return ids
    .split(' ')
    .filter((id) => id !== '')
    .map((id) => document.getElementById(id)!.textContent!)
}

function expectNoLine(): void {
  expect(screen.queryByText(/^Also show/)).not.toBeInTheDocument()
  expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
  expect(saveDescription()).toEqual([])
}

beforeEach(() => {
  fetchOpenedCount.mockReset().mockResolvedValue(7)
})

describe('EventFormDialog: a series edit that shares more', () => {
  type Step = (user: User) => Promise<void>
  it.each<readonly [string, string, Step, Step]>([
    ['a looser level', LINE, (u) => pickLevel(u, 'Public'), (u) => pickLevel(u, 'Friends')],
    ...(
      [
        ['the location', 'Share location'],
        ['the description', 'Share description'],
        ['the Note 1', 'Share Note 1'],
      ] as const
    ).map(([part, name]): readonly [string, string, Step, Step] => [
      part,
      `Also show ${part} of upcoming sessions to friends?`,
      (u) => press(u, name),
      (u) => press(u, name),
    ]),
  ])('asks while %s is opened, and stops when it is put back', async (_, asked, change, back) => {
    const user = open()
    const line = screen.getByTestId(LINE_TEST_ID)
    expect(line).toHaveAttribute('role', 'status')
    expect(line).toBeEmptyDOMElement()

    await change(user)

    // The same region, mounted empty, so a screen reader hears it fill.
    expect(screen.getByTestId(LINE_TEST_ID)).toBe(line)
    expect(line.textContent).toBe(asked)
    expect(line).toBeVisible()
    expect(saveDescription()).toEqual([asked])
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(asked)
    expect(screen.getByRole('radio', { name: 'Keep them as they are' })).toBeChecked()

    await back(user)

    expect(line).toBeEmptyDOMElement()
    expectNoLine()
  })

  it('sends the answer with the save, "keep" unless told otherwise', async () => {
    const onSubmit = vi.fn()
    const user = open({}, { onSubmit, seriesId: SERIES_ID })
    await press(user, 'Save')
    expect(onSubmit.mock.lastCall![0]).not.toHaveProperty('upcomingSharing')
    expect(fetchOpenedCount).not.toHaveBeenCalled()

    await press(user, 'Share location')
    expect(
      await screen.findByText('Also show the location of 7 upcoming sessions to friends?'),
    ).toBeVisible()
    expect(fetchOpenedCount).toHaveBeenCalledExactlyOnceWith({
      seriesId: SERIES_ID,
      visibility: 'friends',
      locationVisible: true,
    })
    await press(user, 'Save')
    expect(onSubmit.mock.lastCall![0]).toMatchObject({ upcomingSharing: 'keep' })

    await user.click(screen.getByRole('radio', { name: 'Share them too' }))
    await press(user, 'Save')
    expect(onSubmit.mock.lastCall![0]).toMatchObject({ upcomingSharing: 'share' })
  })

  it('counts by the rule the save writes, a fixed series freed with a new time too', async () => {
    const user = open({ fixed: true }, { seriesId: SERIES_ID })
    await press(user, 'Share location')
    const asked = { seriesId: SERIES_ID, visibility: 'friends', locationVisible: true }
    expect(fetchOpenedCount).toHaveBeenLastCalledWith(asked)

    await user.click(screen.getByRole('switch', { name: FIXED_SWITCH_LABEL }))
    expect(fetchOpenedCount).toHaveBeenCalledTimes(1)
    await press(user, 'Tuesday')
    expect(fetchOpenedCount).toHaveBeenLastCalledWith({ ...asked, changesRule: true })
    expect(fetchOpenedCount).toHaveBeenCalledTimes(2)

    // Fixed again: the rule is back as stored, and so is what the save does.
    await user.click(screen.getByRole('switch', { name: FIXED_SWITCH_LABEL }))
    expect(fetchOpenedCount).toHaveBeenLastCalledWith(asked)
  })

  it('counts by the level the save writes, a stricter one too', async () => {
    const user = open({ visibility: 'public' }, { seriesId: SERIES_ID })
    await press(user, 'Share location')
    await pickLevel(user, 'Friends')
    expect(fetchOpenedCount).toHaveBeenLastCalledWith({
      seriesId: SERIES_ID,
      visibility: 'friends',
      locationVisible: true,
    })
  })

  it('measures a draft against the series as stored', () => {
    open({ visibility: 'public' }, { baselineValues: SERIES })
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName(LINE)
  })

  it('says nothing for a stricter level or a share switched off', async () => {
    const user = open({ locationVisible: true })
    await press(user, 'Share location')
    await press(user, 'Share Link 1')
    expectNoLine()
    await pickLevel(user, 'Private')
    expectNoLine()
  })

  it('says nothing for a change that is not about sharing', async () => {
    const user = open()
    await user.type(screen.getByRole('textbox', { name: 'Title' }), ' club')
    expectNoLine()
  })

  it('stands beside the kept occurrences and the reason Save is blocked', async () => {
    const user = open({}, { keptFixedCount: 3 })
    await pickLevel(user, 'Public')
    await user.clear(screen.getByRole('textbox', { name: 'Title' }))

    const [kept, line, reason, ...rest] = saveDescription()
    expect(kept).toBe(KEPT)
    expect(line).toBe(LINE)
    expect(reason).toMatch(/title/i)
    expect(rest).toEqual([])
  })

  it('says nothing on an edit of one event', async () => {
    const user = open({ recurrence: undefined })
    await pickLevel(user, 'Public')
    expect(screen.queryByTestId(LINE_TEST_ID)).not.toBeInTheDocument()
    expectNoLine()
  })

  it('says nothing on a new repeating event', async () => {
    const user = open({}, { mode: 'create' })
    await pickLevel(user, 'Public')
    expect(screen.queryByTestId(LINE_TEST_ID)).not.toBeInTheDocument()
    expectNoLine()
  })

  it('has no violations in either theme while it asks', async () => {
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    const user = open()
    await pickLevel(user, 'Public')
    expect(screen.getByRole('radiogroup')).toBeVisible()
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.className = theme
      expect(await axe(document.body, options)).toHaveNoViolations()
    }
  })
})
