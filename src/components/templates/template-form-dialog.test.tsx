import * as React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import {
  createTemplateSchema,
  type EventTemplate,
  type SaveTemplateResult,
} from '@/lib/event-templates'
import { TemplateFormDialog } from './template-form-dialog'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastError },
}))

const GEAR_NAME_REFUSAL =
  "Use letters, numbers, spaces and - ' & + . / ( ), starting with a letter or number"
const LEG_ID = '0b000000-0000-4000-8000-00000000000b'
const LEG_DAY: EventTemplate = {
  id: LEG_ID,
  name: 'Leg day',
  title: 'Legs',
  durationMinutes: 90,
  allDay: false,
  color: 'blue',
  details: [{ id: 'note-1', kind: 'note', text: 'Warm up first', shared: false }],
  needs: ['Bench'],
}

const saveMock = vi.fn<(fields: unknown) => Promise<SaveTemplateResult>>()
const savedMock = vi.fn()
const openChangeMock = vi.fn()

function dialogElement(template: EventTemplate | null, open = true): React.JSX.Element {
  return (
    <TemplateFormDialog
      open={open}
      onOpenChange={openChangeMock}
      template={template}
      onSave={saveMock}
      onSaved={savedMock}
      ownedGear={['Bench', 'Yoga mat']}
    />
  )
}

function renderDialog(template: EventTemplate | null = null): void {
  render(dialogElement(template))
}

function dialog(): HTMLElement {
  return screen.getByRole('dialog')
}

function field(name: string): HTMLElement {
  return within(dialog()).getByRole('textbox', { name })
}

function lengthField(): HTMLElement {
  return within(dialog()).getByRole('spinbutton', { name: 'Length in minutes' })
}

function allDaySwitch(): HTMLElement {
  return within(dialog()).getByRole('switch', { name: 'All day' })
}

async function fillNew(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.type(field('Name'), '  Reading ')
  await user.type(field('Title'), ' Read a chapter ')
}

async function save(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(within(dialog()).getByRole('button', { name: 'Save template' }))
}

beforeEach(() => {
  saveMock.mockReset()
  savedMock.mockReset()
  openChangeMock.mockReset()
  toastError.mockReset()
})

afterEach(() => {
  document.documentElement.className = ''
})

describe('TemplateFormDialog (#828)', () => {
  it('opens empty for a new template: an hour long, no colour, no blocks', () => {
    renderDialog()
    expect(dialog()).toHaveAccessibleName('New template')
    expect(field('Name')).toHaveValue('')
    expect(field('Title')).toHaveValue('')
    expect(lengthField()).toHaveValue(60)
    expect(lengthField()).toHaveAttribute('min', '1')
    expect(lengthField()).toHaveAttribute('max', '1440')
    expect(within(dialog()).getByRole('button', { name: 'Color: default' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(dialog()).queryByRole('textbox', { name: /Note 1/ })).toBeNull()
  })

  it('opens filled in with the template being edited', () => {
    renderDialog(LEG_DAY)
    expect(dialog()).toHaveAccessibleName('Edit template')
    expect(field('Name')).toHaveValue('Leg day')
    expect(field('Title')).toHaveValue('Legs')
    expect(lengthField()).toHaveValue(90)
    expect(within(dialog()).getByRole('button', { name: 'Color: blue' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(field('Note 1 text')).toHaveValue('Warm up first')
  })

  it('sends the trimmed fields, no colour as null, and blank checklist items dropped', async () => {
    const created: EventTemplate = { ...LEG_DAY, id: 'new-id', name: 'Reading' }
    saveMock.mockResolvedValue({ data: created })
    const user = userEvent.setup()
    renderDialog()

    await fillNew(user)
    await user.clear(lengthField())
    await user.type(lengthField(), '45')
    await user.click(within(dialog()).getByRole('button', { name: 'Add checklist' }))
    await user.type(field('Checklist 1 label'), 'Kit')
    await user.type(field('Checklist 1 item 1'), 'Book')
    await user.click(within(dialog()).getByRole('button', { name: 'Add item to Checklist 1' }))
    await save(user)

    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(saveMock.mock.calls[0]![0]).toMatchObject({
      name: 'Reading',
      title: 'Read a chapter',
      durationMinutes: 45,
      allDay: false,
      color: null,
      details: [{ kind: 'checklist', label: 'Kit', items: [{ text: 'Book' }] }],
    })
    await waitFor(() => expect(savedMock).toHaveBeenCalledWith(created))
  })

  it('opens a new template timed, with All day off (#368)', () => {
    renderDialog()
    expect(allDaySwitch()).toHaveAttribute('aria-checked', 'false')
    expect(lengthField()).toBeInTheDocument()
  })

  it('All day hides the length and saves an all-day template (#368)', async () => {
    saveMock.mockResolvedValue({ data: LEG_DAY })
    const user = userEvent.setup()
    renderDialog()

    await fillNew(user)
    await user.click(allDaySwitch())
    expect(allDaySwitch()).toHaveAttribute('aria-checked', 'true')
    expect(within(dialog()).queryByRole('spinbutton', { name: 'Length in minutes' })).toBeNull()
    await save(user)

    expect(saveMock.mock.calls[0]![0]).toMatchObject({
      name: 'Reading',
      allDay: true,
      durationMinutes: 1440,
    })
  })

  it('opens an all-day template with All day on and saves it all-day (#368)', async () => {
    saveMock.mockResolvedValue({ data: LEG_DAY })
    const user = userEvent.setup()
    renderDialog({ ...LEG_DAY, durationMinutes: 1440, allDay: true })

    expect(allDaySwitch()).toHaveAttribute('aria-checked', 'true')
    expect(within(dialog()).queryByRole('spinbutton', { name: 'Length in minutes' })).toBeNull()
    await save(user)

    expect(saveMock.mock.calls[0]![0]).toMatchObject({ allDay: true, durationMinutes: 1440 })
  })

  it('turning All day off on an all-day template offers an hour, not the whole day (#368)', async () => {
    saveMock.mockResolvedValue({ data: LEG_DAY })
    const user = userEvent.setup()
    renderDialog({ ...LEG_DAY, durationMinutes: 1440, allDay: true })

    await user.click(allDaySwitch())
    expect(lengthField()).toHaveValue(60)
    await save(user)

    expect(saveMock.mock.calls[0]![0]).toMatchObject({ allDay: false, durationMinutes: 60 })
  })

  it('sends the gear chosen, and a name still typed when it is saved', async () => {
    const user = userEvent.setup()
    saveMock.mockResolvedValue({ data: LEG_DAY })
    renderDialog(LEG_DAY)
    expect(within(dialog()).getByRole('button', { name: 'Bench' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await user.click(within(dialog()).getByRole('button', { name: 'Yoga mat' }))
    await user.type(field('Gear needed'), ' Foam  roller ')
    await save(user)
    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({ needs: ['Bench', 'Yoga mat', 'Foam roller'] }),
    )
  })

  it('a name left typed that is on the gear list is saved as it is listed there', async () => {
    const user = userEvent.setup()
    saveMock.mockResolvedValue({ data: LEG_DAY })
    renderDialog(LEG_DAY)
    await user.type(field('Gear needed'), 'YOGA MAT')
    await save(user)
    expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ needs: ['Bench', 'Yoga mat'] }))
  })

  it('refuses a typed gear name at its field, and sends nothing', async () => {
    const user = userEvent.setup()
    renderDialog(LEG_DAY)
    await user.type(field('Gear needed'), '<b>')
    await save(user)
    expect(field('Gear needed')).toHaveAccessibleDescription(GEAR_NAME_REFUSAL)
    expect(field('Gear needed')).toHaveFocus()
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('shows the gear refusal beside the others, focusing the first field', async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.type(field('Gear needed'), '<b>')
    await save(user)
    expect(field('Gear needed')).toBeInvalid()
    expect(field('Name')).toHaveFocus()
  })

  it('sends a picked colour by its name', async () => {
    saveMock.mockResolvedValue({ data: LEG_DAY })
    const user = userEvent.setup()
    renderDialog(LEG_DAY)

    await user.click(within(dialog()).getByRole('button', { name: 'Color: green' }))
    await save(user)

    expect(saveMock.mock.calls[0]![0]).toMatchObject({ name: 'Leg day', color: 'green' })
  })

  it('refuses an empty name and title at their fields, focusing the first, and sends nothing', async () => {
    const user = userEvent.setup()
    renderDialog()

    await save(user)

    expect(saveMock).not.toHaveBeenCalled()
    expect(field('Name')).toHaveAttribute('aria-invalid', 'true')
    expect(field('Name')).toHaveAccessibleDescription('Enter a name')
    expect(field('Title')).toHaveAttribute('aria-invalid', 'true')
    expect(field('Title')).toHaveAccessibleDescription('Enter a title')
    expect(field('Name')).toHaveFocus()
  })

  it('refuses a length outside 1 to 1440 minutes at its field', async () => {
    const user = userEvent.setup()
    renderDialog({ ...LEG_DAY, durationMinutes: 2000 })

    await save(user)

    expect(saveMock).not.toHaveBeenCalled()
    expect(lengthField()).toHaveAttribute('aria-invalid', 'true')
    expect(lengthField()).toHaveAccessibleDescription('Enter a length from 1 to 1440 minutes')
    expect(lengthField()).toHaveFocus()
    expect(field('Name')).not.toHaveAttribute('aria-invalid', 'true')
  })

  it('refuses an emptied length at its field', async () => {
    const user = userEvent.setup()
    renderDialog(LEG_DAY)

    await user.clear(lengthField())
    await save(user)

    expect(saveMock).not.toHaveBeenCalled()
    expect(lengthField()).toHaveAccessibleDescription('Enter a length from 1 to 1440 minutes')
    expect(lengthField()).toHaveFocus()
  })

  it('clears a field error once the fields pass', async () => {
    saveMock.mockResolvedValue({ data: LEG_DAY })
    const user = userEvent.setup()
    renderDialog()

    await save(user)
    await fillNew(user)
    await save(user)

    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(field('Name')).not.toHaveAttribute('aria-invalid', 'true')
  })

  it('refuses a block the details rules refuse, at the block, and sends nothing', async () => {
    const user = userEvent.setup()
    renderDialog()

    await fillNew(user)
    await user.click(within(dialog()).getByRole('button', { name: 'Add checklist' }))
    await save(user)

    expect(saveMock).not.toHaveBeenCalled()
    expect(within(dialog()).getByText(/add a label/i)).toBeInTheDocument()
  })

  it.each([
    ['invalid', { error: 'Keep it short', code: 'invalid' }, 'Keep it short'],
    ['not_found', { error: 'Template not found', code: 'not_found' }, 'Template not found'],
    ['cap', { error: 'You can keep up to 50 templates', code: 'cap' }, 'up to 50 templates'],
    ['failed', { error: 'boom', code: 'failed' }, 'Could not save. Try again.'],
    ['rate_limited', { error: 'Too many requests', code: 'rate_limited' }, 'Could not save.'],
  ] as const)(
    'a refused save (%s) says why and keeps the dialog open',
    async (_c, answer, text) => {
      saveMock.mockResolvedValue(answer)
      const user = userEvent.setup()
      renderDialog()

      await fillNew(user)
      await save(user)

      // DetailsEditor keeps its own (empty) alert, so the form's line is found by its words.
      expect(await within(dialog()).findByText(text, { exact: false })).toHaveAttribute(
        'role',
        'alert',
      )
      expect(savedMock).not.toHaveBeenCalled()
      expect(field('Name')).toHaveValue('  Reading ')
    },
  )

  it('opens a stored colour the rules no longer know as the default, and saves it as none', async () => {
    saveMock.mockResolvedValue({ data: LEG_DAY })
    const user = userEvent.setup()
    renderDialog({ ...LEG_DAY, color: 'x'.repeat(40) })

    expect(within(dialog()).getByRole('button', { name: 'Color: default' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await save(user)

    expect(saveMock.mock.calls[0]![0]).toMatchObject({ name: 'Leg day', color: null })
  })

  it('refuses fields turned down with no field to show it at with a line, and sends nothing', async () => {
    const refused = createTemplateSchema.safeParse({
      name: 'Leg day',
      title: 'Legs',
      durationMinutes: 90,
      allDay: false,
      color: null,
      details: 'x',
    })
    const parse = vi.spyOn(createTemplateSchema, 'safeParse').mockReturnValueOnce(refused)
    const user = userEvent.setup()
    renderDialog(LEG_DAY)

    await save(user)

    parse.mockRestore()
    expect(refused.success).toBe(false)
    expect(saveMock).not.toHaveBeenCalled()
    expect(within(dialog()).getByText("This template can't be saved as it is.")).toHaveAttribute(
      'role',
      'alert',
    )
  })

  it('drops a refusal that lands after the dialog closed', async () => {
    let answer: (value: SaveTemplateResult) => void = () => {}
    saveMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    const { rerender } = render(dialogElement(null))

    await fillNew(user)
    await save(user)
    rerender(dialogElement(null, false))
    await act(async () => answer({ error: 'You can keep up to 50 templates', code: 'cap' }))
    rerender(dialogElement(null))

    expect(within(dialog()).queryByText(/up to 50/)).toBeNull()
    expect(within(dialog()).getByRole('button', { name: 'Save template' })).toBeEnabled()
  })

  it('still hands on a save that lands after the dialog closed', async () => {
    let answer: (value: SaveTemplateResult) => void = () => {}
    saveMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    const { rerender } = render(dialogElement(null))

    await fillNew(user)
    await save(user)
    rerender(dialogElement(null, false))
    await act(async () => answer({ data: LEG_DAY }))

    // The template exists now; the list decides what a late save changes.
    expect(savedMock).toHaveBeenCalledWith(LEG_DAY)
  })

  it('a save that throws shows the generic line', async () => {
    saveMock.mockRejectedValue(new Error('network'))
    const user = userEvent.setup()
    renderDialog()

    await fillNew(user)
    await save(user)

    expect(await within(dialog()).findByText('Could not save. Try again.')).toHaveAttribute(
      'role',
      'alert',
    )
  })

  it('a save from an older build shows only the reload notice and keeps the draft (cybond-specs#49)', async () => {
    saveMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    const user = userEvent.setup()
    renderDialog()

    await fillNew(user)
    await save(user)

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    expect(within(dialog()).queryByText('Could not save. Try again.')).toBeNull()
    expect(field('Name')).toHaveValue('  Reading ')
    expect(within(dialog()).getByRole('button', { name: 'Save template' })).toBeInTheDocument()
  })

  it('sends one save while one is open', async () => {
    let answer: (value: SaveTemplateResult) => void = () => {}
    saveMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    renderDialog()

    await fillNew(user)
    await save(user)
    await user.click(within(dialog()).getByRole('button', { name: /Saving/ }))
    // A second submit that lands before the button disables (a fast double Enter).
    fireEvent.submit(dialog().querySelector('form')!)
    expect(saveMock).toHaveBeenCalledTimes(1)
    answer({ data: LEG_DAY })
    await waitFor(() => expect(savedMock).toHaveBeenCalledTimes(1))
  })

  it('has no axe violations in dark and light themes, with errors showing', async () => {
    const user = userEvent.setup()
    renderDialog(LEG_DAY)
    await user.clear(field('Name'))
    await save(user)
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(dialog())).toHaveNoViolations()
    }
  })
})
