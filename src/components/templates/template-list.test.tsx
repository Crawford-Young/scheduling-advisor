import * as React from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import type { EventTemplate, SaveTemplateResult } from '@/lib/event-templates'
import { TemplateList } from './template-list'

const toastError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastError },
}))

// The actions arrive as props from the page (#828), so plain mocks stand in for them.
const renameMock = vi.fn()
const deleteMock = vi.fn()
const createMock = vi.fn()
const editMock = vi.fn()

const LEG_ID = '0b000000-0000-4000-8000-00000000000b'
const READ_ID = '0c000000-0000-4000-8000-00000000000c'

const TEMPLATES: readonly EventTemplate[] = [
  {
    id: LEG_ID,
    name: 'Leg day',
    title: 'Legs',
    durationMinutes: 90,
    allDay: false,
    color: 'blue',
    details: [],
    needs: [],
  },
  {
    id: READ_ID,
    name: 'Reading',
    title: 'Read',
    durationMinutes: 30,
    allDay: false,
    color: null,
    details: [],
    needs: [],
  },
]

/** An outer form proves Enter in the rename field never submits one. */
const outerSubmit = vi.fn((e: React.FormEvent) => e.preventDefault())

function listPage(
  templates: readonly EventTemplate[] = TEMPLATES,
  ownedGear: readonly string[] = [],
): React.JSX.Element {
  return (
    <main>
      <form aria-label="outer" onSubmit={outerSubmit}>
        <TemplateList
          templates={templates}
          ownedGear={ownedGear}
          createTemplate={createMock}
          editTemplate={editMock}
          renameTemplate={renameMock}
          deleteTemplate={deleteMock}
        />
      </form>
    </main>
  )
}

function renderList(
  templates?: readonly EventTemplate[],
  ownedGear?: readonly string[],
): ReturnType<typeof render> {
  return render(listPage(templates, ownedGear))
}

function list(): HTMLElement {
  return screen.getByRole('main')
}

function formDialog(): HTMLElement {
  return screen.getByRole('dialog')
}

beforeEach(() => {
  renameMock.mockReset()
  deleteMock.mockReset()
  createMock.mockReset()
  editMock.mockReset()
  outerSubmit.mockClear()
  toastError.mockReset()
})

afterEach(() => {
  document.documentElement.className = ''
})

describe('TemplateList', () => {
  it('says how to make one when there are no templates', () => {
    renderList([])
    expect(within(list()).getByText('No templates yet.')).toBeInTheDocument()
    expect(
      within(list()).getByText(
        'Choose New template or Browse templates, or Save as template on an event.',
      ),
    ).toBeInTheDocument()
    expect(within(list()).queryByRole('list')).toBeNull()
  })

  it('lists each template by name with the title and length it fills in', () => {
    renderList()
    const items = within(list()).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Leg day')
    expect(items[0]).toHaveTextContent('Legs · 1 h 30 min')
    expect(items[1]).toHaveTextContent('Reading')
    expect(items[1]).toHaveTextContent('Read · 30 min')
    expect(within(list()).queryByText(/No templates yet\./)).toBeNull()
  })

  it.each([
    ['no templates', []],
    ['a template', TEMPLATES],
  ])('links to Browse templates with %s', (_name, templates) => {
    renderList(templates)
    const browse = screen.getByRole('link', { name: 'Browse templates' })
    expect(browse).toHaveAttribute('href', '/templates/browse')
    expect(browse).toHaveClass('h-11')
    expect(screen.getByRole('button', { name: 'New template' })).toHaveClass('h-11')
  })

  describe('the gear marker', () => {
    const NEEDY = [{ ...TEMPLATES[0]!, needs: ['Bench', 'Yoga mat'] }, TEMPLATES[1]!]

    it('names the gear a template needs that the person does not list', () => {
      renderList(NEEDY, ['yoga mat'])
      const [leg, reading] = within(list()).getAllByRole('listitem')
      expect(within(leg!).getByText('Needs: Bench')).toBeInTheDocument()
      expect(within(leg!).getByRole('button', { name: 'Edit Leg day' })).toBeEnabled()
      expect(within(reading!).queryByText(/Needs:/)).toBeNull()
    })

    it.each([
      ['the person lists it all', ['Bench', 'Yoga mat']],
      ['their gear list is empty', []],
    ])('shows none when %s', (_label, owned) => {
      renderList(NEEDY, owned)
      expect(within(list()).queryByText(/Needs:/)).toBeNull()
    })

    it('follows a save at once, from the gear offered in the dialog', async () => {
      const user = userEvent.setup()
      editMock.mockResolvedValue({ data: { ...TEMPLATES[1]!, needs: ['Lamp'] } })
      renderList(TEMPLATES, ['Desk'])
      await user.click(screen.getByRole('button', { name: 'Edit Reading' }))
      expect(within(formDialog()).getByRole('button', { name: 'Desk' })).toBeInTheDocument()
      await user.type(within(formDialog()).getByRole('textbox', { name: 'Gear needed' }), 'Lamp')
      await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))
      expect(editMock).toHaveBeenCalledWith({
        id: READ_ID,
        needs: { added: ['Lamp'], removed: [] },
      })
      expect(await screen.findByText('Needs: Lamp')).toBeInTheDocument()
    })
  })

  it("shows each template's colour as a decorative swatch and says its name", () => {
    renderList([...TEMPLATES, { ...TEMPLATES[0]!, id: 'x', name: 'Odd', color: 'not-a-colour' }])
    const items = within(list()).getAllByRole('listitem')
    const swatch = (i: number): Element => items[i]!.querySelector('[data-template-swatch]')!
    expect(swatch(0)).toHaveAttribute('aria-hidden', 'true')
    expect(swatch(0)).toHaveClass('bg-event-blue')
    expect(items[0]).toHaveTextContent('Legs · 1 h 30 min · Blue')
    expect(swatch(1)).toHaveClass('bg-event-default')
    expect(items[1]).toHaveTextContent('Read · 30 min · Default')
    expect(swatch(2)).toHaveClass('bg-event-default')
    expect(items[2]).toHaveTextContent('· Default')
  })

  it('says All day in place of the length for an all-day template (#368)', () => {
    renderList([
      {
        ...TEMPLATES[0]!,
        id: 'rest',
        name: 'Rest day',
        title: 'Rest',
        durationMinutes: 1440,
        allDay: true,
      },
    ])
    const [item] = within(list()).getAllByRole('listitem')
    expect(item).toHaveTextContent('Rest · All day · Blue')
    expect(item).not.toHaveTextContent('24 h')
  })

  it('puts the row actions on their own full-width line on phones', () => {
    renderList()
    const edit = within(list()).getAllByRole('button', { name: /^Edit / })[0]!
    expect(edit.parentElement?.parentElement?.className).toContain('max-md:w-full')
  })

  it('renames on Enter without submitting an enclosing form', async () => {
    renameMock.mockResolvedValue({ data: { id: LEG_ID, name: 'Legs and core' } })
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    expect(field).toHaveValue('Leg day')
    expect(field).toHaveFocus()
    await user.clear(field)
    await user.type(field, '  Legs and core {Enter}')

    expect(outerSubmit).not.toHaveBeenCalled()
    expect(renameMock).toHaveBeenCalledWith({ id: LEG_ID, name: 'Legs and core' })
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(within(list()).getAllByRole('listitem')[0]).toHaveTextContent('Legs and core')
    expect(screen.getByRole('status')).toHaveTextContent('Renamed to Legs and core')
    expect(screen.getByRole('button', { name: 'Rename Legs and core' })).toHaveFocus()
  })

  it('renames with the Save button', async () => {
    renameMock.mockResolvedValue({ data: { id: READ_ID, name: 'Books' } })
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Reading' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    await user.clear(field)
    await user.type(field, 'Books')
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(renameMock).toHaveBeenCalledWith({ id: READ_ID, name: 'Books' })
    await waitFor(() =>
      expect(within(list()).getAllByRole('listitem')[1]).toHaveTextContent('Books'),
    )
  })

  it('refuses an empty name at the field and sends nothing', async () => {
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    await user.clear(field)
    await user.type(field, '{Enter}')

    expect(renameMock).not.toHaveBeenCalled()
    expect(outerSubmit).not.toHaveBeenCalled()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field).toHaveAccessibleDescription('Enter a name')
  })

  it('moves focus back to the field when Save name finds it empty', async () => {
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    await user.clear(field)
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(renameMock).not.toHaveBeenCalled()
    expect(field).toHaveFocus()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field).toHaveAccessibleDescription('Enter a name')
  })

  it('ignores keys other than Enter and Escape in the field', async () => {
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '{Tab}')
    expect(renameMock).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Template name' })).toBeInTheDocument()
  })

  it.each([
    ['Escape', '{Escape}'],
    ['Cancel', null],
  ])('%s leaves the name as it was', async (_how, keys) => {
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    const field = screen.getByRole('textbox', { name: 'Template name' })
    await user.type(field, ' extra')
    if (keys === null) await user.click(screen.getByRole('button', { name: 'Cancel rename' }))
    else await user.type(field, keys)

    expect(screen.queryByRole('textbox')).toBeNull()
    expect(renameMock).not.toHaveBeenCalled()
    expect(within(list()).getAllByRole('listitem')[0]).toHaveTextContent('Leg day')
    expect(screen.getByRole('button', { name: 'Rename Leg day' })).toHaveFocus()
  })

  it.each([
    [
      'the action message for invalid',
      { error: 'Keep it short', code: 'invalid' },
      'Keep it short',
    ],
    [
      'the action message for not_found',
      { error: 'Template not found', code: 'not_found' },
      'Template not found',
    ],
    ['a generic line for failed', { error: 'boom', code: 'failed' }, 'Could not save. Try again.'],
  ])('a refused rename shows %s and keeps the field open', async (_name, result, text) => {
    renameMock.mockResolvedValue(result)
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '!{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveValue('Leg day!')
    // Cancel shows the name the template still has.
    await user.click(screen.getByRole('button', { name: 'Cancel rename' }))
    expect(screen.getByRole('button', { name: 'Rename Leg day' })).toBeInTheDocument()
  })

  it('a rename that throws shows the generic line', async () => {
    renameMock.mockRejectedValue(new Error('network'))
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save. Try again.')
  })

  it('a rename from an older build shows only the reload notice and keeps the name (cybond-specs#49)', async () => {
    renameMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '!{Enter}')

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveValue('Leg day!')
  })

  it('sends one rename while one is open', async () => {
    let answer: (value: unknown) => void = () => {}
    renameMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    await user.type(screen.getByRole('textbox', { name: 'Template name' }), '{Enter}{Enter}')
    expect(screen.getByRole('button', { name: 'Saving…' })).toHaveAttribute('aria-disabled', 'true')
    expect(renameMock).toHaveBeenCalledTimes(1)
    answer({ data: { id: LEG_ID, name: 'Leg day' } })
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
  })

  it('deletes after a confirm and moves focus to the next template', async () => {
    deleteMock.mockResolvedValue({ data: { id: LEG_ID } })
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Delete Leg day' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Delete "Leg day"?' })
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }))

    expect(deleteMock).toHaveBeenCalledWith({ id: LEG_ID })
    await waitFor(() => expect(within(list()).getAllByRole('listitem')).toHaveLength(1))
    expect(screen.getByRole('status')).toHaveTextContent('Deleted Leg day')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Rename Reading' })).toHaveFocus(),
    )
  })

  it('moves focus to the template before when the last one goes', async () => {
    deleteMock.mockResolvedValue({ data: { id: READ_ID } })
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Delete Reading' }))
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    )

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Rename Leg day' })).toHaveFocus(),
    )
  })

  it('shows the empty state, focused, once the only template goes', async () => {
    deleteMock.mockResolvedValue({ data: { id: LEG_ID } })
    const user = userEvent.setup()
    renderList([TEMPLATES[0]!])

    await user.click(screen.getByRole('button', { name: 'Delete Leg day' }))
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    )

    await waitFor(() =>
      expect(screen.getByText('No templates yet.').closest('[data-focus-key]')).toHaveFocus(),
    )
  })

  async function confirmDelete(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByRole('button', { name: 'Delete Leg day' }))
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    )
  }

  it('a refused delete keeps the template and says so', async () => {
    deleteMock.mockResolvedValue({ error: 'x', code: 'rate_limited' })
    const user = userEvent.setup()
    renderList()

    await confirmDelete(user)

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete. Try again.')
    expect(within(list()).getAllByRole('listitem')).toHaveLength(2)
  })

  it.each([
    ['failed', () => deleteMock.mockResolvedValueOnce({ error: 'x', code: 'failed' })],
    ['got no answer', () => deleteMock.mockRejectedValueOnce(new Error('Failed to fetch'))],
  ])('asks for a reload after a delete that %s, and Delete still works', async (_name, arrange) => {
    deleteMock.mockResolvedValue({ data: { id: LEG_ID } })
    arrange()
    const user = userEvent.setup()
    renderList()

    await confirmDelete(user)

    const notice = await screen.findByRole('alert')
    expect(notice).toHaveTextContent("We couldn't tell if this was deleted. Reload to see.")
    expect(within(notice).getByRole('button', { name: 'Reload' })).toHaveClass('min-h-11')
    expect(within(list()).getAllByRole('listitem')).toHaveLength(2)

    await confirmDelete(user)
    await waitFor(() => expect(within(list()).getAllByRole('listitem')).toHaveLength(1))
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })

  it('a delete from an older build shows only the reload notice and keeps the template (cybond-specs#49)', async () => {
    deleteMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Delete Leg day' }))
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    )

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(within(list()).getAllByRole('listitem')).toHaveLength(2)
  })

  it('New template opens an empty dialog, creates on save and lists it last', async () => {
    const created: EventTemplate = {
      id: '0d000000-0000-4000-8000-00000000000d',
      name: 'Yoga',
      title: 'Yoga flow',
      durationMinutes: 60,
      allDay: false,
      color: null,
      details: [],
      needs: [],
    }
    createMock.mockResolvedValue({ data: created })
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'New template' }))
    expect(formDialog()).toHaveAccessibleName('New template')
    await user.type(within(formDialog()).getByRole('textbox', { name: 'Name' }), 'Yoga')
    await user.type(within(formDialog()).getByRole('textbox', { name: 'Title' }), 'Yoga flow')
    await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))

    expect(createMock).toHaveBeenCalledWith({
      name: 'Yoga',
      title: 'Yoga flow',
      durationMinutes: 60,
      allDay: false,
      color: null,
      details: [],
      needs: [],
    })
    expect(editMock).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const items = within(list()).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items[2]).toHaveTextContent('Yoga flow · 1 h')
    expect(screen.getByRole('status')).toHaveTextContent('Created Yoga')
  })

  it('creates the first template from the empty state', async () => {
    createMock.mockResolvedValue({ data: TEMPLATES[0] })
    const user = userEvent.setup()
    renderList([])

    await user.click(screen.getByRole('button', { name: 'New template' }))
    await user.type(within(formDialog()).getByRole('textbox', { name: 'Name' }), 'Leg day')
    await user.type(within(formDialog()).getByRole('textbox', { name: 'Title' }), 'Legs')
    await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))

    await waitFor(() => expect(within(list()).getAllByRole('listitem')).toHaveLength(1))
    expect(within(list()).queryByText(/No templates yet\./)).toBeNull()
  })

  it('Edit opens the dialog filled in, updates that template on save and shows it', async () => {
    editMock.mockResolvedValue({ data: { ...TEMPLATES[1]!, title: 'Read a chapter' } })
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Edit Reading' }))
    expect(formDialog()).toHaveAccessibleName('Edit template')
    const title = within(formDialog()).getByRole('textbox', { name: 'Title' })
    expect(title).toHaveValue('Read')
    await user.type(title, ' a chapter')
    await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))

    expect(editMock).toHaveBeenCalledWith({ id: READ_ID, title: 'Read a chapter' })
    expect(createMock).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const items = within(list()).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[1]).toHaveTextContent('Read a chapter · 30 min')
    expect(screen.getByRole('status')).toHaveTextContent('Saved Reading')
  })

  it('an edit sends only what was changed and then shows the stored template', async () => {
    const stored = { ...TEMPLATES[0]!, name: 'Squats', title: 'Heavy legs', durationMinutes: 45 }
    editMock.mockResolvedValue({ data: stored })
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Edit Leg day' }))
    await user.clear(within(formDialog()).getByRole('textbox', { name: 'Name' }))
    await user.type(within(formDialog()).getByRole('textbox', { name: 'Name' }), 'Squats')
    await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))

    expect(editMock).toHaveBeenCalledWith({ id: LEG_ID, name: 'Squats' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(within(list()).getAllByRole('listitem')[0]).toHaveTextContent('Heavy legs · 45 min')
  })

  it('leaves a stored colour the rules no longer know alone until another is picked', async () => {
    const unknown = { ...TEMPLATES[0]!, color: 'mauve' }
    editMock.mockResolvedValue({ data: unknown })
    const user = userEvent.setup()
    renderList([unknown])

    await user.click(screen.getByRole('button', { name: 'Edit Leg day' }))
    await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.click(screen.getByRole('button', { name: 'Edit Leg day' }))
    await user.click(within(formDialog()).getByRole('button', { name: 'Color: green' }))
    await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))

    expect(editMock.mock.calls).toEqual([[{ id: LEG_ID }], [{ id: LEG_ID, color: 'green' }]])
  })

  it('a save that lands after its dialog closed lists the template and leaves the next dialog open', async () => {
    const created: EventTemplate = { ...TEMPLATES[1]!, id: 'late', name: 'Yoga', title: 'Yoga' }
    let answer: (value: SaveTemplateResult) => void = () => {}
    createMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'New template' }))
    await user.type(within(formDialog()).getByRole('textbox', { name: 'Name' }), 'Yoga')
    await user.type(within(formDialog()).getByRole('textbox', { name: 'Title' }), 'Yoga')
    await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.click(screen.getByRole('button', { name: 'Edit Leg day' }))
    await act(async () => answer({ data: created }))

    // The open dialog hides the page behind it from the accessibility tree.
    const page = screen.getByRole('main', { hidden: true })
    expect(within(page).getAllByRole('listitem', { hidden: true })).toHaveLength(3)
    expect(within(page).getByRole('status', { hidden: true })).toHaveTextContent('Created Yoga')
    expect(formDialog()).toHaveAccessibleName('Edit template')
    expect(within(formDialog()).getByRole('textbox', { name: 'Name' })).toHaveValue('Leg day')
  })

  describe('a newer read of the page', () => {
    const COPY: EventTemplate = { ...TEMPLATES[1]!, id: 'copy', name: 'Yoga', title: 'Yoga' }

    it('lists a template saved elsewhere, in place of the empty state', () => {
      const { rerender } = renderList([])
      rerender(listPage([COPY]))

      expect(screen.getAllByRole('listitem')).toHaveLength(1)
      expect(screen.getByText('Yoga')).toBeInTheDocument()
      expect(screen.queryByText('No templates yet.')).toBeNull()
    })

    it('does not bring back a template deleted here', async () => {
      deleteMock.mockResolvedValue({ data: { id: LEG_ID } })
      const user = userEvent.setup()
      const { rerender } = renderList()
      await user.click(screen.getByRole('button', { name: 'Delete Leg day' }))
      await user.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
      )
      await waitFor(() => expect(screen.queryByText('Leg day')).toBeNull())
      rerender(listPage([...TEMPLATES, COPY]))

      expect(screen.queryByText('Leg day')).toBeNull()
      expect(screen.getAllByRole('listitem')).toHaveLength(2)
    })

    it('lists a template made here once when the read arrives before the answer', async () => {
      let answer: (value: SaveTemplateResult) => void = () => {}
      createMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
      const user = userEvent.setup()
      const { rerender } = renderList()
      await user.click(screen.getByRole('button', { name: 'New template' }))
      await user.type(within(formDialog()).getByRole('textbox', { name: 'Name' }), 'Yoga')
      await user.type(within(formDialog()).getByRole('textbox', { name: 'Title' }), 'Yoga')
      await user.click(within(formDialog()).getByRole('button', { name: 'Save template' }))
      rerender(listPage([...TEMPLATES, COPY]))
      await act(async () => answer({ data: COPY }))

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(screen.getAllByRole('listitem')).toHaveLength(3)
      expect(screen.getAllByText('Yoga')).toHaveLength(1)
    })
  })

  it('opens each dialog fresh: a closed edit leaves nothing in the next one', async () => {
    const user = userEvent.setup()
    renderList()

    await user.click(screen.getByRole('button', { name: 'Edit Leg day' }))
    await user.type(within(formDialog()).getByRole('textbox', { name: 'Name' }), ' extra')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(editMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Edit Leg day' }))
    expect(within(formDialog()).getByRole('textbox', { name: 'Name' })).toHaveValue('Leg day')
  })

  it('has no axe violations in dark and light themes, listed and empty', async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(screen.getByRole('button', { name: 'Rename Leg day' }))
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })

  it('has no axe violations when empty', async () => {
    renderList([])
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('has no axe violations with the dialog open', async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(screen.getByRole('button', { name: 'New template' }))
    expect(await axe(formDialog())).toHaveNoViolations()
  })
})

describe('TemplateList: one long unbroken word', () => {
  it('may break the name and the line under it anywhere', () => {
    const word = 'w'.repeat(80)
    renderList([{ ...TEMPLATES[0]!, name: word, title: word }])
    expect(screen.getByText(word)).toHaveClass('wrap-anywhere')
    expect(screen.getByText(new RegExp(`^${word} · `))).toHaveClass('wrap-anywhere')
  })
})

describe('TemplateList — closing the form dialog', () => {
  it.each(['New template', 'Edit Reading'])('returns focus to %s on Escape', async (name) => {
    const user = userEvent.setup()
    renderList()
    const opener = screen.getByRole('button', { name })
    await user.click(opener)

    await user.keyboard('{Escape}')

    await waitFor(() => expect(opener).toHaveFocus())
  })
})
