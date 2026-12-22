import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { MAX_TEMPLATE_NAME_LENGTH, type EventTemplate } from '@/lib/event-templates'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

// cybond-specs#31 slice 1 (My templates), written from the Done-when: the
// "Add from template" menu lists My templates above the built-in four; picking
// one fills title, duration, color and fresh-id blocks and writes nothing until
// Save; an existing event offers "Save as template", the name defaulting to
// the title. The save is injected (`onSaveAsTemplate`): the dialog imports no
// server action.

const saveEventAsTemplate = vi.fn()
const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastError },
}))

import { EventFormDialog } from './event-form-dialog'
import type { EventFormDialogProps, EventFormValues } from './event-form-dialog'

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  saveEventAsTemplate.mockReset()
  toastError.mockReset()
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

const MINUTE_MS = 60_000
const TIMED = {
  title: 'Standup',
  startAt: '2025-06-15T09:00:00.000Z',
  endAt: '2025-06-15T10:00:00.000Z',
}
const NOTE: DetailBlock = { id: 'n1', kind: 'note', text: 'Warm up first', shared: false }
const MINE: EventTemplate = {
  id: 'tpl-1',
  name: 'Leg day',
  title: 'Gym',
  durationMinutes: 90,
  allDay: false,
  color: 'green',
  details: [NOTE],
}
// Saved from an all-day event (#368): it stays all-day, a whole day long.
const REST_DAY: EventTemplate = {
  id: 'tpl-2',
  name: 'Rest day',
  title: 'Rest',
  durationMinutes: 1440,
  allDay: true,
  color: 'blue',
  details: [],
}

/** Local 00:00 and 23:59 of the seeded event's own day, as an all-day save sends them. */
function seededDay(): { readonly startAt: string; readonly endAt: string } {
  const day = new Date(TIMED.startAt)
  const at = (hours: number, minutes: number): string =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes).toISOString()
  return { startAt: at(0, 0), endAt: at(23, 59) }
}

function renderDialog(props: Partial<EventFormDialogProps> = {}): {
  readonly onSubmit: ReturnType<typeof vi.fn>
} {
  const onSubmit = vi.fn()
  render(
    <EventFormDialog
      open
      onOpenChange={vi.fn()}
      onSubmit={onSubmit}
      mode="create"
      initialValues={TIMED}
      myTemplates={[MINE]}
      {...props}
    />,
  )
  return { onSubmit }
}

function submitted(onSubmit: ReturnType<typeof vi.fn>): EventFormValues {
  return onSubmit.mock.calls.at(-1)![0] as EventFormValues
}

describe('creating from one of my templates', () => {
  it('fills title, duration, color and fresh-id blocks, and writes nothing until Save', async () => {
    const user = userEvent.setup()
    const { onSubmit } = renderDialog()
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Leg day' }))

    expect(screen.getByRole('textbox', { name: /title/i })).toHaveValue('Gym')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(saveEventAsTemplate).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Save' }))
    const values = submitted(onSubmit)
    expect(values.title).toBe('Gym')
    expect(values.color).toBe('green')
    const length = new Date(values.endAt!).getTime() - new Date(values.startAt!).getTime()
    expect(length).toBe(MINE.durationMinutes * MINUTE_MS)
    expect(values.details).toHaveLength(1)
    expect(values.details![0]).toMatchObject({ kind: 'note', text: 'Warm up first' })
    expect(values.details![0]!.id).not.toBe(NOTE.id)
  })

  it.each([[true], [false]])(
    'applies each block with the Shared flag it was saved with (share by default: %s)',
    async (shareDetailsByDefault) => {
      const user = userEvent.setup()
      const mixed: DetailBlock[] = [
        { ...NOTE, id: 'a', shared: true },
        { ...NOTE, id: 'b', shared: false },
        { ...NOTE, id: 'c', shared: true },
      ]
      const { onSubmit } = renderDialog({
        shareDetailsByDefault,
        myTemplates: [{ ...MINE, details: mixed }],
      })
      await user.click(screen.getByRole('button', { name: 'Add from template' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Leg day' }))
      await user.click(screen.getByRole('button', { name: 'Save' }))
      expect(submitted(onSubmit).details!.map((b) => b.shared)).toEqual([true, false, true])
    },
  )

  it('keeps an all-day event all day', async () => {
    const user = userEvent.setup()
    const { onSubmit } = renderDialog({ initialValues: { ...TIMED, allDay: true } })
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Leg day' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(submitted(onSubmit).allDay).toBe(true)
  })

  it('makes an all-day event from an all-day template (#368)', async () => {
    const user = userEvent.setup()
    const { onSubmit } = renderDialog({ myTemplates: [MINE, REST_DAY] })
    expect(screen.getByRole('switch', { name: 'All day' })).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Rest day' }))

    expect(screen.getByRole('switch', { name: 'All day' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    const values = submitted(onSubmit)
    expect(values.title).toBe('Rest')
    expect(values.allDay).toBe(true)
    expect({ startAt: values.startAt, endAt: values.endAt }).toEqual(seededDay())
  })

  it('keeps an all-day event all day with an all-day template', async () => {
    const user = userEvent.setup()
    const { onSubmit } = renderDialog({
      initialValues: { ...TIMED, allDay: true },
      myTemplates: [REST_DAY],
    })
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Rest day' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(submitted(onSubmit).allDay).toBe(true)
  })

  it('falls back to the default color for a template with none', async () => {
    const user = userEvent.setup()
    const { onSubmit } = renderDialog({
      initialValues: { ...TIMED, color: 'red' },
      myTemplates: [{ ...MINE, color: null }],
    })
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Leg day' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(submitted(onSubmit).color).toBeNull()
  })
})

describe('picking a template while Fixed holds the time', () => {
  const FIXED_EDIT = {
    mode: 'edit' as const,
    use24h: true,
    initialValues: { ...TIMED, fixed: true },
  }

  function endMinute(): string {
    return (screen.getByRole('spinbutton', { name: 'End time minute' }) as HTMLInputElement).value
  }

  it('leaves a stored-fixed event its stored end time while Fixed stays on', async () => {
    const user = userEvent.setup()
    renderDialog(FIXED_EDIT)
    expect(endMinute()).toBe('00')
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Leg day' }))
    // Save sends no time for a stored-fixed event, so the shown end time stays the stored one.
    expect(screen.getByRole('textbox', { name: /title/i })).toHaveValue('Gym')
    expect(endMinute()).toBe('00')
  })

  it('leaves a fixed event timed when the template is all-day: Fixed locks All day', async () => {
    const user = userEvent.setup()
    renderDialog({ ...FIXED_EDIT, myTemplates: [REST_DAY] })
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Rest day' }))
    expect(screen.getByRole('textbox', { name: /title/i })).toHaveValue('Rest')
    expect(screen.getByRole('switch', { name: 'All day' })).not.toBeChecked()
    expect(endMinute()).toBe('00')
  })

  it('keeps a new fixed event timed with an all-day template, filling the rest (#368)', async () => {
    const user = userEvent.setup()
    const { onSubmit } = renderDialog({
      use24h: true,
      myTemplates: [{ ...REST_DAY, details: [NOTE] }],
    })
    await user.click(screen.getByRole('switch', { name: /fixed/i }))
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Rest day' }))

    expect(screen.getByRole('switch', { name: 'All day' })).not.toBeChecked()
    expect(endMinute()).toBe('00')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    const values = submitted(onSubmit)
    expect(values.fixed).toBe(true)
    expect(values.allDay).toBe(false)
    expect({ startAt: values.startAt, endAt: values.endAt }).toEqual({
      startAt: TIMED.startAt,
      endAt: TIMED.endAt,
    })
    expect(values.title).toBe('Rest')
    expect(values.color).toBe('blue')
    expect(values.details).toHaveLength(1)
    expect(values.details![0]).toMatchObject({ kind: 'note', text: 'Warm up first' })
    expect(values.details![0]!.id).not.toBe(NOTE.id)
  })

  it('takes the template length once Fixed is switched off', async () => {
    const user = userEvent.setup()
    renderDialog(FIXED_EDIT)
    await user.click(screen.getByRole('switch', { name: /fixed/i }))
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Leg day' }))
    expect(endMinute()).toBe('30')
  })
})

describe('Save as template', () => {
  it('is offered only for an existing event', () => {
    renderDialog()
    expect(screen.queryByRole('button', { name: 'Save as template' })).not.toBeInTheDocument()
    cleanup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    expect(screen.getByRole('button', { name: 'Save as template' })).toBeInTheDocument()
  })

  it('names the template after the title by default and saves by event id', async () => {
    saveEventAsTemplate.mockResolvedValue({ data: { ...MINE, name: 'Standup' } })
    const user = userEvent.setup()
    const { onSubmit } = renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    const name = screen.getByRole('textbox', { name: 'Template name' })
    expect(name).toHaveValue('Standup')
    await user.clear(name)
    await user.type(name, 'Morning sync')
    await user.click(screen.getByRole('button', { name: 'Save template' }))
    expect(saveEventAsTemplate).toHaveBeenCalledWith('Morning sync')
    await waitFor(() =>
      expect(screen.getByTestId('save-template-status')).toHaveTextContent(
        'Saved "Standup" to My templates',
      ),
    )
    expect(screen.getByTestId('save-template-status')).toHaveAttribute('role', 'status')
    // The event itself is not saved by this.
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('saves on Enter in the name field without submitting the event', async () => {
    saveEventAsTemplate.mockResolvedValue({ data: MINE })
    const user = userEvent.setup()
    const { onSubmit } = renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '{Enter}')
    expect(saveEventAsTemplate).toHaveBeenCalledWith('Standup')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps Enter in the name field from reaching the event form', async () => {
    saveEventAsTemplate.mockResolvedValue({ data: MINE })
    const user = userEvent.setup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    const name = screen.getByRole('textbox', { name: 'Template name' })
    // fireEvent answers false when a handler called preventDefault().
    expect(fireEvent.keyDown(name, { key: 'Enter' })).toBe(false)
    await waitFor(() => expect(saveEventAsTemplate).toHaveBeenCalledWith('Standup'))
  })

  it('cuts a long title to the name cap for the default name', async () => {
    const user = userEvent.setup()
    renderDialog({
      mode: 'edit',
      onSaveAsTemplate: saveEventAsTemplate,
      initialValues: { ...TIMED, title: '😀'.repeat(MAX_TEMPLATE_NAME_LENGTH + 10) },
    })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveValue(
      '😀'.repeat(MAX_TEMPLATE_NAME_LENGTH),
    )
  })

  it('shows the action message for the cap and a generic one for anything else', async () => {
    saveEventAsTemplate.mockResolvedValueOnce({
      error: 'You can keep up to 50 templates',
      code: 'cap',
    })
    const user = userEvent.setup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    await user.click(screen.getByRole('button', { name: 'Save template' }))
    await waitFor(() =>
      expect(screen.getByTestId('save-template-alert')).toHaveTextContent(
        'You can keep up to 50 templates',
      ),
    )
    expect(screen.getByTestId('save-template-alert')).toHaveAttribute('role', 'alert')

    saveEventAsTemplate.mockRejectedValueOnce(new Error('network'))
    await user.click(screen.getByRole('button', { name: 'Save template' }))
    await waitFor(() =>
      expect(screen.getByTestId('save-template-alert')).toHaveTextContent(
        'Could not save. Try again.',
      ),
    )
  })

  it('shows only the reload notice for a save from an older build, keeping the name (cybond-specs#49)', async () => {
    saveEventAsTemplate.mockRejectedValueOnce(
      new UnrecognizedActionError('Server Action not found'),
    )
    const user = userEvent.setup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    await user.click(screen.getByRole('button', { name: 'Save template' }))

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    expect(screen.getByTestId('save-template-alert')).toBeEmptyDOMElement()
    expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveValue(TIMED.title)
  })

  it('shows the generic message, not the server text, for a failed save', async () => {
    saveEventAsTemplate.mockResolvedValueOnce({ error: 'Failed to save template', code: 'failed' })
    const user = userEvent.setup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    await user.click(screen.getByRole('button', { name: 'Save template' }))
    await waitFor(() =>
      expect(screen.getByTestId('save-template-alert')).toHaveTextContent(
        'Could not save. Try again.',
      ),
    )
    expect(screen.getByTestId('save-template-alert')).not.toHaveTextContent('Failed to save')
  })

  it('sends one save while one is in flight', async () => {
    let finish: (value: unknown) => void = () => undefined
    saveEventAsTemplate.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const user = userEvent.setup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    await user.click(screen.getByRole('button', { name: 'Save template' }))
    await user.click(screen.getByRole('button', { name: 'Saving…' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '{Enter}')
    expect(saveEventAsTemplate).toHaveBeenCalledTimes(1)
    finish({ data: MINE })
    await waitFor(() =>
      expect(screen.getByTestId('save-template-status')).toHaveTextContent(
        'Saved "Leg day" to My templates',
      ),
    )
  })

  it('starts with an empty name for an event that has no title', async () => {
    const user = userEvent.setup()
    renderDialog({
      mode: 'edit',
      onSaveAsTemplate: saveEventAsTemplate,
      initialValues: { startAt: TIMED.startAt, endAt: TIMED.endAt },
    })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveValue('')
  })

  it('checks the name before sending it', async () => {
    const user = userEvent.setup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    await user.clear(screen.getByRole('textbox', { name: 'Template name' }))
    await user.click(screen.getByRole('button', { name: 'Save template' }))
    expect(saveEventAsTemplate).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveAccessibleDescription(
      'Enter a name',
    )
  })

  it('closes again on Cancel, focus back on the opener', async () => {
    const user = userEvent.setup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    await user.click(screen.getByRole('button', { name: 'Cancel template' }))
    expect(screen.queryByRole('textbox', { name: 'Template name' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save as template' })).toHaveFocus()
  })

  it('has no axe violations with the name field open, in both themes', async () => {
    const user = userEvent.setup()
    renderDialog({ mode: 'edit', onSaveAsTemplate: saveEventAsTemplate })
    await user.click(screen.getByRole('button', { name: 'Save as template' }))
    // Radix's focus guards trip this rule in happy-dom only (as in event-form-sharing).
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    expect(await axe(document.body, options)).toHaveNoViolations()
    document.documentElement.className = 'dark'
    expect(await axe(document.body, options)).toHaveNoViolations()
  })
})
