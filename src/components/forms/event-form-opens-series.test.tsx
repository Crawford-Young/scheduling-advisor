import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

// A series edit that shares more than the series did leaves the sessions a
// person made stricter by hand as they are. The form has no confirm dialog, so
// it says so itself, beside Save, for as long as its fields open the series up.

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

const LINE = 'Sessions you made more private stay that way.'
const LINE_TEST_ID = 'stays-private-line'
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
  expect(screen.queryByText(LINE)).not.toBeInTheDocument()
  expect(saveDescription()).not.toContain(LINE)
}

describe('EventFormDialog: a series edit that shares more', () => {
  it.each<readonly [string, (user: User) => Promise<void>, (user: User) => Promise<void>]>([
    ['a looser level', (u) => pickLevel(u, 'Public'), (u) => pickLevel(u, 'Friends')],
    ['the location', (u) => press(u, 'Share location'), (u) => press(u, 'Share location')],
    ['the description', (u) => press(u, 'Share description'), (u) => press(u, 'Share description')],
    ['a detail block', (u) => press(u, 'Share Note 1'), (u) => press(u, 'Share Note 1')],
  ])('says so while %s is opened, and stops when it is put back', async (_, change, back) => {
    const user = open()
    const line = screen.getByTestId(LINE_TEST_ID)
    expect(line).toHaveAttribute('role', 'status')
    expect(line).toBeEmptyDOMElement()

    await change(user)

    // The same region, mounted empty, so a screen reader hears it fill.
    expect(screen.getByTestId(LINE_TEST_ID)).toBe(line)
    expect(line.textContent).toBe(LINE)
    expect(line).toBeVisible()
    expect(saveDescription()).toEqual([LINE])

    await back(user)

    expect(line).toBeEmptyDOMElement()
    expectNoLine()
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

  it('has no violations in either theme while the line shows', async () => {
    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    const user = open()
    await pickLevel(user, 'Public')
    expect(screen.getByText(LINE)).toBeVisible()
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.className = theme
      expect(await axe(document.body, options)).toHaveNoViolations()
    }
  })
})
