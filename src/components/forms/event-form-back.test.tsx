import * as React from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

// #799: the browser's Back with the event editor open. An untouched form closes;
// one with a change asks "Discard your changes?" first and keeps every value.
// Every other way of closing is as it was: no question.

const SETTLE_MS = 20
const PAGE = '/calendar'
const QUESTION = 'Discard your changes?'
const MON = 1
const WED = 3

const STORED: Partial<EventFormValues> = {
  title: 'Dentist',
  startAt: '2025-06-16T09:00:00.000Z',
  endAt: '2025-06-16T10:00:00.000Z',
  color: 'green',
  visibility: 'friends',
  location: 'Main street',
  description: 'Bring the card',
  details: [{ id: 'n1', kind: 'note', text: 'Floss', shared: false }],
}

const STORED_SERIES: Partial<EventFormValues> = {
  ...STORED,
  recurrence: { freq: 'weekly', weekdays: [MON, WED] },
  dayVariants: [{ weekday: MON, title: 'Hills' }],
  usesGear: false,
  tracked: true,
  weeklyTarget: 2,
}

const originalTz = process.env['TZ']

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  process.env['TZ'] = 'UTC'
  window.history.pushState({ tree: 'before' }, '', '/before')
  window.history.pushState({ tree: 'page' }, '', PAGE)
})

afterEach(async () => {
  cleanup()
  await settle()
  if (originalTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = originalTz
})

async function settle(): Promise<void> {
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS)))
}

async function back(): Promise<void> {
  act(() => window.history.back())
  await settle()
}

interface Opened {
  readonly user: UserEvent
  readonly onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>
}

/** The editor as every caller mounts it: gone once it closes. */
async function openEditor(props: Partial<EventFormDialogProps> = {}): Promise<Opened> {
  const onOpenChange = vi.fn<(open: boolean) => void>()
  function Host(): React.JSX.Element {
    const [open, setOpen] = React.useState(true)
    return (
      <main>
        {open && (
          <EventFormDialog
            open
            mode="edit"
            initialValues={STORED}
            onSubmit={vi.fn()}
            {...props}
            onOpenChange={(next) => {
              onOpenChange(next)
              setOpen(next)
            }}
          />
        )}
      </main>
    )
  }
  render(<Host />)
  await settle()
  return { user: userEvent.setup(), onOpenChange }
}

function editor(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-form-sheet]')
}

function question(): HTMLElement | null {
  return screen.queryByRole('alertdialog', { name: QUESTION })
}

describe('Back on an unchanged editor', () => {
  it.each<[string, Partial<EventFormDialogProps>]>([
    ['a stored event', {}],
    ['a stored series', { initialValues: STORED_SERIES, showUsesGear: true, showTracking: true }],
    ['a new event', { mode: 'create', initialValues: undefined }],
    ['a new habit', { mode: 'create', initialValues: { ...STORED, details: [], tracked: true } }],
  ])('closes %s and stays on the page', async (_what, props) => {
    const { onOpenChange } = await openEditor(props)
    await back()
    expect(question()).toBeNull()
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
    expect(editor()).toBeNull()
    expect(window.location.pathname).toBe(PAGE)
  })

  it('counts an Nth weekday that is no longer in force as no change', async () => {
    const { user } = await openEditor({
      initialValues: { ...STORED_SERIES, dayVariants: [], recurrence: { freq: 'monthly' } },
    })
    const pick = async (select: string, option: RegExp): Promise<void> => {
      await user.click(screen.getByRole('combobox', { name: select }))
      await user.click(await screen.findByRole('option', { name: option }))
    }
    await pick('Monthly mode', /Nth weekday/)
    await pick('Ordinal', /last/i)
    await pick('Monthly mode', /On day/)
    await back()
    expect(question()).toBeNull()
    expect(editor()).toBeNull()
  })

  it('counts an added extra time as a change', async () => {
    const { user } = await openEditor({ initialValues: STORED_SERIES, editsSeries: true })
    await user.click(screen.getByRole('button', { name: 'Add a time' }))
    await back()
    expect(question()).not.toBeNull()
  })

  it('counts a change taken back as no change', async () => {
    const { user } = await openEditor()
    const title = screen.getByRole('textbox', { name: 'Title' })
    await user.type(title, '!')
    await user.type(title, '{Backspace}')
    await user.clear(title)
    await user.type(title, 'Dentist')
    await back()
    expect(editor()).toBeNull()
  })

  it('hands focus back as Escape does', async () => {
    const onCloseAutoFocus = vi.fn()
    await openEditor({ onCloseAutoFocus })
    await back()
    await waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalledTimes(1))
  })
})

describe('Back on a changed editor', () => {
  async function changedTitle(): Promise<Opened> {
    const opened = await openEditor()
    const title = screen.getByRole('textbox', { name: 'Title' })
    await opened.user.clear(title)
    await opened.user.type(title, 'Dentist at noon')
    await back()
    return opened
  }

  it('asks, with Keep editing focused, and closes nothing', async () => {
    const { onOpenChange } = await changedTitle()
    const dialog = question()
    expect(dialog).toBeInTheDocument()
    expect(within(dialog!).getByRole('button', { name: 'Keep editing' })).toHaveFocus()
    expect(within(dialog!).getByRole('button', { name: 'Discard' })).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe(PAGE)
    expect(await axe(dialog!)).toHaveNoViolations()
  })

  it.each<[string, (user: UserEvent) => Promise<void>]>([
    ['Keep editing', (user) => user.click(screen.getByRole('button', { name: 'Keep editing' }))],
    ['Escape', (user) => user.keyboard('{Escape}')],
    ['Back', () => back()],
  ])('%s keeps the editor, its values and the focus', async (_how, answer) => {
    const { user, onOpenChange } = await changedTitle()
    await answer(user)
    await waitFor(() => expect(question()).toBeNull())
    const title = screen.getByRole('textbox', { name: 'Title' })
    expect(title).toHaveValue('Dentist at noon')
    await waitFor(() => expect(title).toHaveFocus())
    expect(onOpenChange).not.toHaveBeenCalled()
    // And the next Back asks again.
    await back()
    expect(question()).toBeInTheDocument()
  })

  it('Discard closes both, and the next Back leaves the page', async () => {
    const { user, onOpenChange } = await changedTitle()
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    await settle()
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
    expect(editor()).toBeNull()
    expect(question()).toBeNull()
    await back()
    expect(window.location.pathname).toBe('/before')
  })

  it.each<[string, Partial<EventFormDialogProps>, (user: UserEvent) => Promise<void>]>([
    ['a switch', {}, (user) => user.click(screen.getByRole('switch', { name: 'All day' }))],
    ['a colour', {}, (user) => user.click(screen.getByRole('button', { name: 'Color: blue' }))],
    [
      'a select',
      {},
      async (user) => {
        await user.click(screen.getByRole('combobox', { name: 'Visibility' }))
        await user.click(await screen.findByRole('option', { name: 'Private' }))
      },
    ],
    ['the location', {}, (user) => user.type(screen.getByLabelText('Location'), ' 4')],
    ['the description', {}, (user) => user.type(screen.getByLabelText('Description'), ' too')],
    ['a detail', {}, (user) => user.type(screen.getByDisplayValue('Floss'), ' daily')],
    [
      'a repeat day',
      { initialValues: STORED_SERIES },
      (user) => user.click(screen.getByRole('button', { name: 'Friday' })),
    ],
    [
      'a day of its own',
      { initialValues: STORED_SERIES },
      (user) => user.type(screen.getByDisplayValue('Hills'), ' long'),
    ],
    [
      'uses gear',
      { initialValues: STORED_SERIES, showUsesGear: true },
      (user) => user.click(screen.getByRole('switch', { name: /uses gear/i })),
    ],
  ])('asks after a change to %s', async (_what, props, change) => {
    const { user } = await openEditor(props)
    await change(user)
    await back()
    expect(question()).toBeInTheDocument()
  })

  it('asks when it opened on something unsaved, untouched since', async () => {
    await openEditor({ openedUnsaved: true })
    await back()
    expect(question()).toBeInTheDocument()
  })
})

describe('the other ways to close a changed editor', () => {
  it.each<[string, (user: UserEvent) => Promise<void>]>([
    ['Cancel', (user) => user.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['the X', (user) => user.click(screen.getByRole('button', { name: 'Close' }))],
    ['Escape', (user) => user.keyboard('{Escape}')],
  ])('%s closes at once and leaves no entry behind', async (_how, close) => {
    const { user } = await openEditor()
    await user.type(screen.getByRole('textbox', { name: 'Title' }), ' at noon')
    await close(user)
    await settle()
    expect(question()).toBeNull()
    expect(editor()).toBeNull()
    await back()
    expect(window.location.pathname).toBe('/before')
  })
})
