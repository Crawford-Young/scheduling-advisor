import * as React from 'react'
import { useState } from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { SessionItem } from '@/lib/schemas/session-plan'
import { initialItemDraft, type ItemDraft } from '@/lib/check-in-draft'
import { CheckInFields, CheckInResultChoice } from './check-in-fields'

const ITEMS: readonly SessionItem[] = [
  {
    id: 'goblet',
    name: 'Goblet squat',
    dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 60, weight: '25 lb' },
    cues: [],
  },
  {
    id: 'lunge',
    name: 'Lunge',
    dose: { kind: 'sets', sets: 1, repsMin: 6, repsMax: 6, restSec: 0, perSide: true },
    cues: [],
  },
  {
    id: 'side',
    name: 'Side plank',
    dose: { kind: 'hold', holds: 1, holdSec: 30, perSide: true },
    cues: [],
  },
  { id: 'walk', name: 'Walk', dose: { kind: 'duration', minutes: 1.5 }, cues: [] },
  {
    id: 'bike',
    name: 'Bike',
    dose: { kind: 'intervals', rounds: 6, workSec: 30, restSec: 30 },
    cues: [],
  },
  {
    id: 'fin',
    name: 'Finisher',
    dose: {
      kind: 'circuit',
      rounds: 3,
      parts: [{ id: 'b', name: 'Burpee', dose: { kind: 'duration', minutes: 1 } }],
    },
    cues: [],
  },
]

/** One item's result and fields over its own draft, scoped by a named group for queries. */
function ItemHarness({
  item,
  index,
}: {
  readonly item: SessionItem
  readonly index: number
}): React.JSX.Element {
  const [draft, setDraft] = useState<ItemDraft>(() => initialItemDraft(item, undefined))
  return (
    <div role="group" aria-label={item.name}>
      <CheckInResultChoice
        itemName={item.name}
        status={draft.status}
        describedBy={undefined}
        onChange={(status) => setDraft({ ...draft, status })}
      />
      <CheckInFields item={item} draft={draft} fieldId={`item-${index}`} onChange={setDraft} />
    </div>
  )
}

function renderItems(): void {
  render(
    <>
      {ITEMS.map((item, index) => (
        <ItemHarness key={item.id} item={item} index={index} />
      ))}
    </>,
  )
}

function itemGroup(name: string): HTMLElement {
  return screen.getByRole('group', { name })
}

describe('CheckInResultChoice', () => {
  it('offers Done / Partly / Skipped as 44 px radios named for the item, none chosen yet', () => {
    renderItems()
    const result = screen.getByRole('radiogroup', { name: 'Result, Goblet squat' })
    const radios = within(result).getAllByRole('radio')
    expect(radios.map((r) => r.textContent)).toEqual(['Done', 'Partly', 'Skipped'])
    for (const radio of radios) {
      expect(radio).toHaveAttribute('aria-checked', 'false')
      expect(radio).toHaveClass('h-11')
    }
  })

  it('keeps a result chosen when the chosen one is clicked again', async () => {
    const user = userEvent.setup()
    renderItems()
    const done = within(itemGroup('Walk')).getByRole('radio', { name: 'Done' })
    await user.click(done)
    await user.click(done)
    expect(done).toHaveAttribute('aria-checked', 'true')
  })

  it('points at a problem through aria-describedby when given one', () => {
    render(
      <>
        <p id="problem">Choose a result.</p>
        <CheckInResultChoice
          itemName="Walk"
          status={null}
          describedBy="problem"
          onChange={() => {}}
        />
      </>,
    )
    expect(screen.getByRole('radiogroup', { name: 'Result, Walk' })).toHaveAccessibleDescription(
      'Choose a result.',
    )
  })
})

describe('CheckInFields', () => {
  it('asks for reps per set and the weight, prefilled from the plan, in 44 px inputs', () => {
    renderItems()
    const goblet = itemGroup('Goblet squat')
    const reps = within(goblet).getByRole('group', { name: 'Reps per set' })
    const sets = ['Set 1', 'Set 2', 'Set 3'].map((label) => within(reps).getByLabelText(label))
    for (const field of sets) {
      expect(field).toHaveValue('8')
      expect(field).toHaveAttribute('inputmode', 'numeric')
      expect(field).toHaveClass('h-11')
    }
    expect(within(goblet).getByLabelText('Weight')).toHaveValue('25 lb')
    expect(within(goblet).getByLabelText('Note (optional)')).toHaveClass('h-11')
  })

  it('asks for each side of a per-side set, and each side of a per-side hold', () => {
    renderItems()
    expect(within(itemGroup('Lunge')).getByLabelText('Set 1 left')).toHaveValue('6')
    expect(within(itemGroup('Lunge')).getByLabelText('Set 1 right')).toHaveValue('6')
    const side = within(itemGroup('Side plank')).getByRole('group', { name: 'Seconds held' })
    expect(within(side).getByLabelText('Hold 1 left')).toHaveValue('30')
    expect(within(side).getByLabelText('Hold 1 right')).toHaveValue('30')
    // A hold records the weight used too, free text, empty when the plan names none.
    expect(within(itemGroup('Side plank')).getByLabelText('Weight')).toHaveValue('')
    expect(within(itemGroup('Walk')).queryByLabelText('Weight')).not.toBeInTheDocument()
  })

  it('asks for minutes as a decimal, and rounds completed for intervals and circuits', () => {
    renderItems()
    const minutes = within(itemGroup('Walk')).getByLabelText('Minutes')
    expect(minutes).toHaveValue('1.5')
    expect(minutes).toHaveAttribute('inputmode', 'decimal')
    expect(within(itemGroup('Bike')).getByLabelText('Out of 6')).toHaveValue('6')
    expect(within(itemGroup('Finisher')).getByLabelText('Out of 3')).toHaveValue('3')
  })

  it('edits each value, the weight and the note', async () => {
    const user = userEvent.setup()
    renderItems()
    const goblet = itemGroup('Goblet squat')
    const set2 = within(goblet).getByLabelText('Set 2')
    await user.clear(set2)
    await user.type(set2, '7')
    const weight = within(goblet).getByLabelText('Weight')
    await user.clear(weight)
    await user.type(weight, '30 lb')
    await user.type(within(goblet).getByLabelText('Note (optional)'), 'Easy')
    expect(set2).toHaveValue('7')
    expect(within(goblet).getByLabelText('Set 1')).toHaveValue('8')
    expect(weight).toHaveValue('30 lb')
    expect(within(goblet).getByLabelText('Note (optional)')).toHaveValue('Easy')
  })

  it('hides the numbers when an item is skipped, and brings them back', async () => {
    const user = userEvent.setup()
    renderItems()
    const walk = itemGroup('Walk')
    await user.click(within(walk).getByRole('radio', { name: 'Skipped' }))
    expect(within(walk).queryByLabelText('Minutes')).not.toBeInTheDocument()
    expect(within(walk).getByLabelText('Note (optional)')).toBeInTheDocument()
    await user.click(within(walk).getByRole('radio', { name: 'Partly' }))
    expect(within(walk).getByLabelText('Minutes')).toHaveValue('1.5')
  })

  it('shows an empty input for a value the draft does not hold yet', () => {
    const item = ITEMS[0]!
    render(
      <CheckInFields
        item={item}
        draft={{ ...initialItemDraft(item, undefined), values: [] }}
        fieldId="short"
        onChange={() => undefined}
      />,
    )
    expect(screen.getByLabelText('Set 1')).toHaveValue('')
  })
})
