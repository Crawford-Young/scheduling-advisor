import * as React from 'react'
import { render, screen, waitFor, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import {
  MAX_CHECKLIST_ITEMS,
  MAX_DETAIL_BLOCKS,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import type { MenuTemplate } from '@/lib/event-templates'
import { DetailsEditor, type DetailsEditorError } from './details-editor'

// Radix menus rely on pointer-capture + scrollIntoView DOM APIs happy-dom lacks.
beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

const PLAN = {
  routes: [
    {
      id: 'r',
      name: 'Main',
      items: [
        { id: 'a', name: 'Squat', dose: { kind: 'duration', minutes: 1 }, cues: [] },
        { id: 'b', name: 'Row', dose: { kind: 'duration', minutes: 1 }, cues: [] },
      ],
    },
  ],
}

const NOTE: DetailBlock = { id: 'n1', kind: 'note', text: 'Hello', shared: false }
const LINK: DetailBlock = {
  id: 'l1',
  kind: 'link',
  label: 'Docs',
  url: 'https://a.example',
  shared: false,
}
const CHECKLIST: DetailBlock = {
  id: 'c1',
  kind: 'checklist',
  shared: false,
  label: 'Bring',
  items: [
    { id: 'i1', text: 'Towel', done: false },
    { id: 'i2', text: 'Water', done: true },
  ],
}
const EXERCISE = { id: 'e1', kind: 'exercise', plan: PLAN } as unknown as DetailBlock

function Harness({
  initial = [],
  onChange = vi.fn(),
  error = null,
}: {
  readonly initial?: readonly DetailBlock[]
  readonly onChange?: (blocks: DetailBlock[]) => void
  readonly error?: DetailsEditorError | null
}): React.JSX.Element {
  const [blocks, setBlocks] = React.useState<readonly DetailBlock[]>(initial)
  return (
    <DetailsEditor
      blocks={blocks}
      error={error}
      onChange={(next) => {
        setBlocks(next)
        onChange(next)
      }}
    />
  )
}

function lastBlocks(onChange: ReturnType<typeof vi.fn>): DetailBlock[] {
  return onChange.mock.calls.at(-1)![0] as DetailBlock[]
}

describe('DetailsEditor — adding blocks', () => {
  it('shows a Details heading and an empty list to start', () => {
    render(<Harness />)
    expect(screen.getByRole('heading', { name: 'Details' })).toBeInTheDocument()
    expect(screen.queryAllByRole('group')).toHaveLength(0)
  })

  it('adds an empty note, checklist and link, each named by kind and position', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness onChange={onChange} />)
    await user.click(screen.getByRole('button', { name: 'Add note' }))
    await user.click(screen.getByRole('button', { name: 'Add checklist' }))
    await user.click(screen.getByRole('button', { name: 'Add link' }))
    await user.click(screen.getByRole('button', { name: 'Add link' }))
    expect(screen.getByRole('group', { name: 'Note 1' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Checklist 1' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Link 2' })).toBeInTheDocument()
    const blocks = lastBlocks(onChange)
    expect(blocks.map((b) => b.kind)).toEqual(['note', 'checklist', 'link', 'link'])
    expect(blocks[0]).toEqual({ id: expect.any(String), kind: 'note', text: '', shared: false })
    expect(new Set(blocks.map((b) => b.id)).size).toBe(4)
  })

  it('appends a template’s blocks from the "Add from template" menu', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness initial={[NOTE]} onChange={onChange} />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Meeting' }))
    const blocks = lastBlocks(onChange)
    expect(blocks.map((b) => b.kind)).toEqual(['note', 'checklist', 'link'])
    expect(blocks[1]).toMatchObject({ kind: 'checklist', label: 'Agenda' })
    expect(blocks[2]).toMatchObject({ kind: 'link', label: 'Meeting link', url: '' })
    expect(screen.getByRole('textbox', { name: 'Checklist 1 label' })).toHaveValue('Agenda')
  })

  it('offers all four templates', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    const items = await screen.findAllByRole('menuitem')
    expect(items.map((i) => i.textContent)).toEqual(['Meeting', 'Class', 'Appointment', 'Errand'])
  })

  it('disables a template that would push the list past the cap', async () => {
    const user = userEvent.setup()
    const almostFull = Array.from({ length: MAX_DETAIL_BLOCKS - 1 }, (_, i) => ({
      ...NOTE,
      id: `n${i}`,
    }))
    render(<Harness initial={almostFull} />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    expect(await screen.findByRole('menuitem', { name: 'Meeting' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(screen.getByRole('menuitem', { name: 'Errand' })).not.toHaveAttribute('aria-disabled')
  })

  it('moves focus to the Details heading when adding the last allowed block hides the add row', async () => {
    const user = userEvent.setup()
    const almostFull = Array.from({ length: MAX_DETAIL_BLOCKS - 1 }, (_, i) => ({
      ...NOTE,
      id: `n${i}`,
    }))
    render(<Harness initial={almostFull} />)
    await user.click(screen.getByRole('button', { name: 'Add note' }))
    expect(screen.queryByRole('button', { name: 'Add note' })).not.toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Details' }))
  })

  it('moves focus to the Details heading when a template fills the list', async () => {
    const user = userEvent.setup()
    const almostFull = Array.from({ length: MAX_DETAIL_BLOCKS - 1 }, (_, i) => ({
      ...NOTE,
      id: `n${i}`,
    }))
    render(<Harness initial={almostFull} />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Errand' }))
    expect(screen.queryByRole('button', { name: 'Add from template' })).not.toBeInTheDocument()
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Details' })),
    )
  })

  it('leaves focus on the add button while there is still room', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Add note' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add note' }))
  })

  it('hides every add control once the list holds the most blocks allowed', () => {
    const full = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, i) => ({ ...NOTE, id: `n${i}` }))
    render(<Harness initial={full} />)
    expect(screen.queryByRole('button', { name: 'Add note' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add checklist' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add link' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add from template' })).not.toBeInTheDocument()
  })
})

describe('DetailsEditor — editing blocks', () => {
  it('edits a note’s text', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness initial={[NOTE]} onChange={onChange} />)
    const text = screen.getByRole('textbox', { name: 'Note 1 text' })
    await user.clear(text)
    await user.type(text, 'Bring ID')
    expect(lastBlocks(onChange)).toEqual([
      { id: 'n1', kind: 'note', text: 'Bring ID', shared: false },
    ])
  })

  it('edits a link’s label and address', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness initial={[NOTE, LINK]} onChange={onChange} />)
    await user.clear(screen.getByRole('textbox', { name: 'Link 1 label' }))
    await user.type(screen.getByRole('textbox', { name: 'Link 1 label' }), 'Agenda')
    await user.clear(screen.getByRole('textbox', { name: 'Link 1 address' }))
    await user.type(screen.getByRole('textbox', { name: 'Link 1 address' }), 'https://b.example')
    expect(lastBlocks(onChange)).toEqual([
      NOTE,
      { id: 'l1', kind: 'link', label: 'Agenda', url: 'https://b.example', shared: false },
    ])
  })

  it('edits a checklist’s label and items, toggles done, adds and removes items', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness initial={[CHECKLIST]} onChange={onChange} />)
    await user.clear(screen.getByRole('textbox', { name: 'Checklist 1 label' }))
    await user.type(screen.getByRole('textbox', { name: 'Checklist 1 label' }), 'Pack')
    await user.clear(screen.getByRole('textbox', { name: 'Checklist 1 item 1' }))
    await user.type(screen.getByRole('textbox', { name: 'Checklist 1 item 1' }), 'Shoes')
    await user.click(screen.getByRole('checkbox', { name: 'Checklist 1 item 1 done' }))
    await user.click(screen.getByRole('checkbox', { name: 'Checklist 1 item 2 done' }))
    await user.click(screen.getByRole('button', { name: 'Add item to Checklist 1' }))
    await user.type(screen.getByRole('textbox', { name: 'Checklist 1 item 3' }), 'Snack')
    await user.click(screen.getByRole('button', { name: 'Remove item 2 from Checklist 1' }))
    const [list] = lastBlocks(onChange)
    expect(list).toEqual({
      id: 'c1',
      kind: 'checklist',
      shared: false,
      label: 'Pack',
      items: [
        { id: 'i1', text: 'Shoes', done: true },
        { id: expect.any(String), text: 'Snack', done: false },
      ],
    })
  })

  it('keeps at least one item: a lone item has no remove button', () => {
    render(
      <Harness initial={[{ ...CHECKLIST, items: [{ id: 'i1', text: 'Only', done: false }] }]} />,
    )
    expect(screen.queryByRole('button', { name: /Remove item 1/ })).not.toBeInTheDocument()
  })

  it('hides "Add item" once a checklist holds the most items allowed', () => {
    const items = Array.from({ length: MAX_CHECKLIST_ITEMS }, (_, i) => ({
      id: `i${i}`,
      text: `Item ${i}`,
      done: false,
    }))
    render(<Harness initial={[{ ...CHECKLIST, items }]} />)
    expect(
      screen.queryByRole('button', { name: 'Add item to Checklist 1' }),
    ).not.toBeInTheDocument()
  })
})

describe('DetailsEditor — reorder and remove', () => {
  it('moves a block up and down, naming the block in each button', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness initial={[NOTE, LINK, CHECKLIST]} onChange={onChange} />)
    await user.click(screen.getByRole('button', { name: 'Move Link 1 up' }))
    expect(lastBlocks(onChange).map((b) => b.id)).toEqual(['l1', 'n1', 'c1'])
    await user.click(screen.getByRole('button', { name: 'Move Note 1 down' }))
    expect(lastBlocks(onChange).map((b) => b.id)).toEqual(['l1', 'c1', 'n1'])
  })

  it('the first block cannot move up nor the last move down (aria-disabled, focus kept)', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness initial={[NOTE, LINK]} onChange={onChange} />)
    const up = screen.getByRole('button', { name: 'Move Note 1 up' })
    const down = screen.getByRole('button', { name: 'Move Link 1 down' })
    expect(up).toHaveAttribute('aria-disabled', 'true')
    expect(down).toHaveAttribute('aria-disabled', 'true')
    expect(up).not.toBeDisabled()
    await user.click(up)
    await user.click(down)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps focus on the moved block’s same move button', async () => {
    const user = userEvent.setup()
    render(<Harness initial={[NOTE, LINK, CHECKLIST]} />)
    await user.click(screen.getByRole('button', { name: 'Move Checklist 1 up' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Checklist 1 up' }))
    await user.click(screen.getByRole('button', { name: 'Move Note 1 down' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Note 1 down' }))
  })

  it('moves focus to the other move button when the pressed one hits the edge', async () => {
    const user = userEvent.setup()
    render(<Harness initial={[NOTE, LINK, CHECKLIST]} />)
    await user.click(screen.getByRole('button', { name: 'Move Link 1 up' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Link 1 down' }))
    // Now Link, Note, Checklist: moving Note down makes it last.
    await user.click(screen.getByRole('button', { name: 'Move Note 1 down' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move Note 1 up' }))
  })

  it('follows the moved block even when the move renumbers its name', async () => {
    const second: DetailBlock = { id: 'n2', kind: 'note', text: 'Second', shared: false }
    const user = userEvent.setup()
    render(<Harness initial={[NOTE, second]} />)
    await user.click(screen.getByRole('button', { name: 'Move Note 1 down' }))
    // The block that was "Note 1" is now last, so it is "Note 2"; its Up button holds focus.
    const moved = screen.getByRole('group', { name: 'Note 2' })
    expect(within(moved).getByRole('textbox')).toHaveValue('Hello')
    expect(document.activeElement).toBe(
      within(moved).getByRole('button', { name: 'Move Note 2 up' }),
    )
  })

  it('removing a checklist item focuses the previous item’s text, else "Add item"', async () => {
    const user = userEvent.setup()
    const three: DetailBlock = {
      ...CHECKLIST,
      items: [
        { id: 'i1', text: 'Towel', done: false },
        { id: 'i2', text: 'Water', done: false },
        { id: 'i3', text: 'Snack', done: false },
      ],
    }
    render(<Harness initial={[three]} />)
    await user.click(screen.getByRole('button', { name: 'Remove item 2 from Checklist 1' }))
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Checklist 1 item 1' }))
    expect(document.activeElement).toHaveValue('Towel')
    await user.click(screen.getByRole('button', { name: 'Remove item 1 from Checklist 1' }))
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Add item to Checklist 1' }),
    )
  })

  it('removes a block and moves focus to the Details heading', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness initial={[NOTE, LINK]} onChange={onChange} />)
    await user.click(screen.getByRole('button', { name: 'Remove Note 1' }))
    expect(lastBlocks(onChange)).toEqual([LINK])
    expect(screen.getByRole('heading', { name: 'Details' })).toHaveFocus()
  })
})

describe('DetailsEditor — exercise block', () => {
  it('shows the plan read-only as its one-line summary, with only Share and Remove actions', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<Harness initial={[NOTE, EXERCISE]} onChange={onChange} />)
    const group = screen.getByRole('group', { name: 'Exercise plan' })
    expect(group).toHaveTextContent('2 items · Squat, Row')
    expect(within(group).queryByRole('textbox')).not.toBeInTheDocument()
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Share Exercise plan', 'Remove Exercise plan'])
    await user.click(within(group).getByRole('button', { name: 'Remove Exercise plan' }))
    expect(lastBlocks(onChange)).toEqual([NOTE])
  })
})

describe('DetailsEditor — error', () => {
  it('keeps an empty alert region mounted with no error', () => {
    render(<Harness initial={[LINK]} />)
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })

  it('shows the error and links it from the block at fault', () => {
    render(
      <Harness
        initial={[NOTE, LINK]}
        error={{ text: 'Link 1: enter an https:// address', blockId: 'l1', id: 1 }}
      />,
    )
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Link 1: enter an https:// address')
    // The destructive TEXT tone: the base tone measures 3.7:1 on the dark card.
    expect(alert).toHaveClass('text-destructive-text')
    expect(screen.getByRole('group', { name: 'Link 1' })).toHaveAccessibleDescription(
      'Link 1: enter an https:// address',
    )
    expect(screen.getByRole('group', { name: 'Note 1' })).not.toHaveAttribute('aria-describedby')
  })
})

describe('DetailsEditor — My templates', () => {
  const MINE: MenuTemplate = {
    id: 'tpl-1',
    name: 'Leg day',
    title: 'Gym',
    durationMinutes: 90,
    allDay: false,
    color: 'green',
    details: [NOTE, CHECKLIST],
  }

  function MineHarness({
    onChange = vi.fn(),
    onApplyTemplate = vi.fn(),
    initial = [],
    template = MINE,
  }: {
    readonly onChange?: (blocks: DetailBlock[]) => void
    readonly onApplyTemplate?: (template: MenuTemplate) => void
    readonly template?: MenuTemplate
    readonly initial?: readonly DetailBlock[]
  }): React.JSX.Element {
    const [blocks, setBlocks] = React.useState<readonly DetailBlock[]>(initial)
    return (
      <DetailsEditor
        blocks={blocks}
        error={null}
        myTemplates={[template]}
        onApplyTemplate={onApplyTemplate}
        onChange={(next) => {
          setBlocks(next)
          onChange(next)
        }}
      />
    )
  }

  it('lists My templates above the built-in four, each group labelled', async () => {
    const user = userEvent.setup()
    render(<MineHarness />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    const items = await screen.findAllByRole('menuitem')
    expect(items.map((i) => i.textContent)).toEqual([
      'Leg day',
      'Meeting',
      'Class',
      'Appointment',
      'Errand',
    ])
    const mine = screen.getByRole('group', { name: 'My templates' })
    const item = within(mine).getByRole('menuitem', { name: 'Leg day' })
    // Its name can break anywhere, as a marked one's can.
    expect(within(item).getByText('Leg day')).toHaveClass('break-words')
    const builtIn = screen.getByRole('group', { name: 'Built-in' })
    expect(within(builtIn).getAllByRole('menuitem')).toHaveLength(4)
  })

  it('says what gear one is missing, and still lets it be picked', async () => {
    const onApplyTemplate = vi.fn()
    const needy = { ...MINE, missingGear: ['Bench', 'Yoga mat'] }
    const user = userEvent.setup()
    render(<MineHarness template={needy} onApplyTemplate={onApplyTemplate} />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    const item = await screen.findByRole('menuitem', { name: 'Leg day Needs: Bench, Yoga mat' })
    expect(within(item).getByText('Needs: Bench, Yoga mat')).toBeInTheDocument()
    await user.click(item)
    expect(onApplyTemplate).toHaveBeenCalledWith(needy)
  })

  it('picking one appends its blocks with fresh ids and hands the template up', async () => {
    const onChange = vi.fn()
    const onApplyTemplate = vi.fn()
    const user = userEvent.setup()
    render(<MineHarness onChange={onChange} onApplyTemplate={onApplyTemplate} />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Leg day' }))
    const blocks = lastBlocks(onChange)
    expect(blocks.map((b) => b.kind)).toEqual(['note', 'checklist'])
    expect(blocks[0]).toMatchObject({ text: 'Hello' })
    expect(blocks.map((b) => b.id)).not.toContain(NOTE.id)
    expect(onApplyTemplate).toHaveBeenCalledWith(MINE)
  })

  it('disables a template of mine whose blocks would pass the cap', async () => {
    const user = userEvent.setup()
    const almostFull = Array.from({ length: MAX_DETAIL_BLOCKS - 1 }, (_, i) => ({
      ...NOTE,
      id: `n${i}`,
    }))
    render(<MineHarness initial={almostFull} />)
    await user.click(screen.getByRole('button', { name: 'Add from template' }))
    expect(await screen.findByRole('menuitem', { name: 'Leg day' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })

  describe('with the list full', () => {
    const FULL = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, i) => ({ ...NOTE, id: `n${i}` }))

    it('keeps "Add from template" visible but aria-disabled, with the reason as its description', () => {
      render(<MineHarness initial={FULL} />)
      const trigger = screen.getByRole('button', { name: 'Add from template' })
      expect(trigger).toHaveAttribute('aria-disabled', 'true')
      expect(trigger).toHaveAccessibleDescription(
        `A list holds at most ${MAX_DETAIL_BLOCKS} blocks. Remove one to add from a template.`,
      )
    })

    it('opens no menu and adds nothing when pressed', async () => {
      const onChange = vi.fn()
      const user = userEvent.setup()
      render(<MineHarness initial={FULL} onChange={onChange} />)
      await user.click(screen.getByRole('button', { name: 'Add from template' }))
      expect(screen.queryByRole('menuitem')).not.toBeInTheDocument()
      expect(onChange).not.toHaveBeenCalled()
    })

    it('still hides the note, checklist and link buttons', () => {
      render(<MineHarness initial={FULL} />)
      expect(screen.queryByRole('button', { name: 'Add note' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Add checklist' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Add link' })).not.toBeInTheDocument()
    })

    it('has no axe violations in either theme', async () => {
      render(<MineHarness initial={FULL} />)
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body)).toHaveNoViolations()
      }
      document.documentElement.className = ''
    })
  })
})

describe('DetailsEditor — icon tooltips', () => {
  it.each([
    ['Move Note 1 up', 'Move up'],
    ['Move Note 1 down', 'Move down'],
    ['Remove Note 1', 'Remove'],
    ['Remove item 1 from Checklist 1', 'Remove item'],
  ])('"%s" says "%s" on keyboard focus', (name, text) => {
    render(<Harness initial={[NOTE, CHECKLIST]} />)
    const button = screen.getByRole('button', { name })
    act(() => button.focus())
    expect(screen.getByRole('tooltip').textContent).toBe(text)
  })
})
