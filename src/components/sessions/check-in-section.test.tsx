import * as React from 'react'
import { useRef, useState } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionRoute } from '@/lib/schemas/session-plan'
import { initialItemDraft, type ItemDraft } from '@/lib/check-in-draft'
import { saveCheckIn } from '@/server/actions/check-ins'
import { CheckInSection } from './check-in-section'

vi.mock('@/server/actions/check-ins', () => ({ saveCheckIn: vi.fn() }))

const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const SAVED_AT = '2026-12-01T09:00:00.000Z'

const ROUTE: SessionRoute = {
  id: 'wt',
  name: 'Weights',
  items: [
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
  ],
}

const SMALL: SessionRoute = {
  id: 'main',
  name: 'Main',
  items: [
    {
      id: 'goblet',
      name: 'Goblet squat',
      dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 10, restSec: 60, weight: '25 lb' },
      cues: [],
    },
    { id: 'walk', name: 'Walk', dose: { kind: 'duration', minutes: 2 }, cues: [] },
  ],
}

/** Holds the drafts and saved flag the way the session view does. */
function Harness({ route }: { readonly route: SessionRoute }): React.JSX.Element {
  const [drafts, setDrafts] = useState<readonly ItemDraft[]>(() =>
    route.items.map((item) => initialItemDraft(item, undefined)),
  )
  const [saved, setSaved] = useState(false)
  const [editCount, setEditCount] = useState(0)
  const editCountRef = useRef(0)
  return (
    <CheckInSection
      eventId={EVENT_ID}
      route={route}
      drafts={drafts}
      saved={saved}
      editCount={editCount}
      onItemChange={(itemId, draft) => {
        setDrafts((current) => current.map((d, i) => (route.items[i]!.id === itemId ? draft : d)))
        editCountRef.current += 1
        setEditCount(editCountRef.current)
        setSaved(false)
      }}
      onSaved={(atEdit) => {
        if (atEdit === editCountRef.current) setSaved(true)
      }}
    />
  )
}

function itemGroup(name: string): HTMLElement {
  return screen.getByRole('group', { name })
}

beforeEach(() => {
  vi.mocked(saveCheckIn).mockReset()
  vi.mocked(saveCheckIn).mockResolvedValue({ data: { savedAt: SAVED_AT } })
})

describe('CheckInSection — fields', () => {
  it('offers a Done / Partly / Skipped choice per item, none chosen yet', () => {
    render(<Harness route={ROUTE} />)
    expect(screen.getByRole('heading', { name: 'Check in' })).toBeInTheDocument()
    const result = screen.getByRole('radiogroup', { name: 'Result, Goblet squat' })
    const radios = within(result).getAllByRole('radio')
    expect(radios.map((r) => r.textContent)).toEqual(['Done', 'Partly', 'Skipped'])
    for (const radio of radios) expect(radio).toHaveAttribute('aria-checked', 'false')
  })

  it('asks for reps per set and the weight, prefilled from the plan', () => {
    render(<Harness route={ROUTE} />)
    const goblet = itemGroup('Goblet squat')
    const reps = within(goblet).getByRole('group', { name: 'Reps per set' })
    const sets = ['Set 1', 'Set 2', 'Set 3'].map((label) => within(reps).getByLabelText(label))
    for (const field of sets) {
      expect(field).toHaveValue(8)
      expect(field).toHaveAttribute('inputmode', 'numeric')
    }
    expect(within(goblet).getByLabelText('Weight')).toHaveValue('25 lb')
  })

  it('asks for each side of a per-side set, and each side of a per-side hold', () => {
    render(<Harness route={ROUTE} />)
    expect(within(itemGroup('Lunge')).getByLabelText('Set 1 left')).toHaveValue(6)
    expect(within(itemGroup('Lunge')).getByLabelText('Set 1 right')).toHaveValue(6)
    const side = within(itemGroup('Side plank')).getByRole('group', { name: 'Seconds held' })
    expect(within(side).getByLabelText('Hold 1 left')).toHaveValue(30)
    expect(within(side).getByLabelText('Hold 1 right')).toHaveValue(30)
    // A hold records the weight used too, free text, empty when the plan names none.
    expect(within(itemGroup('Side plank')).getByLabelText('Weight')).toHaveValue('')
    expect(within(itemGroup('Walk')).queryByLabelText('Weight')).not.toBeInTheDocument()
  })

  it('asks for minutes as a decimal, and rounds completed for intervals and circuits', () => {
    render(<Harness route={ROUTE} />)
    const minutes = within(itemGroup('Walk')).getByLabelText('Minutes')
    expect(minutes).toHaveValue(1.5)
    expect(minutes).toHaveAttribute('inputmode', 'decimal')
    expect(within(itemGroup('Bike')).getByLabelText('Out of 6')).toHaveValue(6)
    expect(within(itemGroup('Finisher')).getByLabelText('Out of 3')).toHaveValue(3)
  })

  it('hides the numbers when an item is skipped, and brings them back', async () => {
    const user = userEvent.setup()
    render(<Harness route={ROUTE} />)
    const walk = itemGroup('Walk')
    await user.click(within(walk).getByRole('radio', { name: 'Skipped' }))
    expect(within(walk).queryByLabelText('Minutes')).not.toBeInTheDocument()
    expect(within(walk).getByLabelText('Note (optional)')).toBeInTheDocument()
    await user.click(within(walk).getByRole('radio', { name: 'Partly' }))
    expect(within(walk).getByLabelText('Minutes')).toHaveValue(1.5)
  })

  it('keeps a result chosen when the chosen one is clicked again', async () => {
    const user = userEvent.setup()
    render(<Harness route={SMALL} />)
    const done = within(itemGroup('Walk')).getByRole('radio', { name: 'Done' })
    await user.click(done)
    await user.click(done)
    expect(done).toHaveAttribute('aria-checked', 'true')
  })
})

describe('CheckInSection — saving', () => {
  async function markAll(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(within(itemGroup('Goblet squat')).getByRole('radio', { name: 'Done' }))
    await user.click(within(itemGroup('Walk')).getByRole('radio', { name: 'Skipped' }))
  }

  it('starts unsaved, then saves the edited numbers on the route, with no AI call', async () => {
    const user = userEvent.setup()
    render(<Harness route={SMALL} />)
    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()

    await markAll(user)
    const set2 = within(itemGroup('Goblet squat')).getByLabelText('Set 2')
    await user.clear(set2)
    await user.type(set2, '7')
    const weight = within(itemGroup('Goblet squat')).getByLabelText('Weight')
    await user.clear(weight)
    await user.type(weight, '30 lb')
    await user.type(within(itemGroup('Walk')).getByLabelText('Note (optional)'), 'Rain')
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))

    expect(saveCheckIn).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      routeId: 'main',
      results: [
        {
          itemId: 'goblet',
          status: 'done',
          actual: { kind: 'sets', reps: [8, 7], weight: '30 lb' },
        },
        { itemId: 'walk', status: 'skipped', note: 'Rain' },
      ],
    })
    expect(await screen.findByText('Saved. No AI call.')).toBeInTheDocument()
    expect(screen.queryByText('Not saved yet.')).not.toBeInTheDocument()
  })

  it('goes back to unsaved on any edit after saving', async () => {
    const user = userEvent.setup()
    render(<Harness route={SMALL} />)
    await markAll(user)
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    await screen.findByText('Saved. No AI call.')

    await user.type(within(itemGroup('Goblet squat')).getByLabelText('Set 1'), '0')

    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
  })

  it('shows a problem with the draft inline and sends nothing', async () => {
    const user = userEvent.setup()
    render(<Harness route={SMALL} />)
    await user.click(within(itemGroup('Goblet squat')).getByRole('radio', { name: 'Done' }))
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))

    expect(screen.getByRole('alert')).toHaveTextContent('Choose Done, Partly or Skipped for Walk.')
    // The destructive TEXT tone: the base tone measures 3.7:1 on the dark card.
    expect(screen.getByRole('alert')).toHaveClass('text-destructive-text')
    expect(saveCheckIn).not.toHaveBeenCalled()
  })

  it("shows the server's own message, or a general one, inline", async () => {
    const user = userEvent.setup()
    render(<Harness route={SMALL} />)
    await markAll(user)

    const GENERAL = 'Could not save the check-in. Try again.'
    const save = screen.getByRole('button', { name: 'Save check-in' })
    // The alert is always mounted and its text lands before the save settles,
    // so each step waits for the call, the text, then the settled status: a
    // click while a save is still pending is dropped.
    const saveAndSettle = async (calls: number, message: string): Promise<void> => {
      await user.click(save)
      await waitFor(() => expect(saveCheckIn).toHaveBeenCalledTimes(calls))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(message))
      expect(await screen.findByText('Not saved yet.')).toBeInTheDocument()
    }

    vi.mocked(saveCheckIn).mockResolvedValueOnce({ error: 'This session has no time' })
    await saveAndSettle(1, 'This session has no time')

    vi.mocked(saveCheckIn).mockResolvedValueOnce({ error: { fieldErrors: {} } })
    await saveAndSettle(2, GENERAL)
    const general = within(screen.getByRole('alert')).getByText(GENERAL)

    // A thrown save shows the same text again, as a fresh node.
    vi.mocked(saveCheckIn).mockRejectedValueOnce(new Error('offline'))
    await saveAndSettle(3, GENERAL)
    await waitFor(() => expect(general).not.toBeInTheDocument())
    expect(within(screen.getByRole('alert')).getByText(GENERAL)).toBeInTheDocument()

    // A good save clears the message.
    await user.click(save)
    await screen.findByText('Saved. No AI call.')
    expect(saveCheckIn).toHaveBeenCalledTimes(4)
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })

  it('links a problem to its item, and clears it on the next edit', async () => {
    const user = userEvent.setup()
    render(<Harness route={SMALL} />)
    await user.click(within(itemGroup('Goblet squat')).getByRole('radio', { name: 'Done' }))
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))

    const alert = screen.getByRole('alert')
    const walkResult = screen.getByRole('radiogroup', { name: 'Result, Walk' })
    expect(walkResult).toHaveAttribute('aria-describedby', alert.id)
    expect(walkResult).toHaveAccessibleDescription('Choose Done, Partly or Skipped for Walk.')
    expect(screen.getByRole('radiogroup', { name: 'Result, Goblet squat' })).not.toHaveAttribute(
      'aria-describedby',
    )

    await user.type(within(itemGroup('Goblet squat')).getByLabelText('Note (optional)'), 'x')

    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(walkResult).not.toHaveAttribute('aria-describedby')
  })

  it('announces the same problem again as a fresh node', async () => {
    const user = userEvent.setup()
    render(<Harness route={SMALL} />)
    const save = screen.getByRole('button', { name: 'Save check-in' })
    await user.click(save)
    const first = within(screen.getByRole('alert')).getByText(/Choose Done/)
    await user.click(save)
    const second = within(screen.getByRole('alert')).getByText(/Choose Done/)
    expect(second).toHaveTextContent(first.textContent!)
    expect(second).not.toBe(first)
    expect(first).not.toBeInTheDocument()
  })

  it('keeps a server error linked to no item', async () => {
    const user = userEvent.setup()
    render(<Harness route={SMALL} />)
    await markAll(user)
    vi.mocked(saveCheckIn).mockResolvedValueOnce({ error: 'Event not found' })
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    expect(await screen.findByText('Event not found')).toBeInTheDocument()
    for (const group of screen.getAllByRole('radiogroup')) {
      expect(group).not.toHaveAttribute('aria-describedby')
    }
  })

  it('stays unsaved when the draft is edited while the save is in flight', async () => {
    const user = userEvent.setup()
    let resolve: (value: Awaited<ReturnType<typeof saveCheckIn>>) => void = () => {}
    vi.mocked(saveCheckIn).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    render(<Harness route={SMALL} />)
    await markAll(user)
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    await user.type(within(itemGroup('Goblet squat')).getByLabelText('Set 1'), '0')

    await act(async () => resolve({ data: { savedAt: SAVED_AT } }))

    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
    expect(screen.queryByText('Saved. No AI call.')).not.toBeInTheDocument()
  })

  it('shows a server error even when the draft was edited while the save ran, until the next edit', async () => {
    const user = userEvent.setup()
    let resolve: (value: Awaited<ReturnType<typeof saveCheckIn>>) => void = () => {}
    vi.mocked(saveCheckIn).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    render(<Harness route={SMALL} />)
    await markAll(user)
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    await user.type(within(itemGroup('Goblet squat')).getByLabelText('Set 1'), '0')

    await act(async () => resolve({ error: 'Event not found' }))

    expect(screen.getByRole('alert')).toHaveTextContent('Event not found')
    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()

    await user.type(within(itemGroup('Walk')).getByLabelText('Note (optional)'), 'x')
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })

  it('shows a thrown save failure even when the draft was edited while it ran', async () => {
    const user = userEvent.setup()
    let reject: (reason: unknown) => void = () => {}
    vi.mocked(saveCheckIn).mockReturnValueOnce(
      new Promise((_, r) => {
        reject = r
      }),
    )
    render(<Harness route={SMALL} />)
    await markAll(user)
    await user.click(screen.getByRole('button', { name: 'Save check-in' }))
    await user.type(within(itemGroup('Goblet squat')).getByLabelText('Set 1'), '0')

    await act(async () => reject(new Error('offline')))

    expect(screen.getByRole('alert')).toHaveTextContent('Could not save the check-in. Try again.')
  })

  it('ignores a second press while a save is in flight, keeping focus on the button', async () => {
    const user = userEvent.setup()
    let resolve: (value: Awaited<ReturnType<typeof saveCheckIn>>) => void = () => {}
    vi.mocked(saveCheckIn).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r
      }),
    )
    render(<Harness route={SMALL} />)
    await markAll(user)
    const save = screen.getByRole('button', { name: 'Save check-in' })

    await user.click(save)
    expect(save).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('Saving…')).toBeInTheDocument()
    await user.click(save)
    expect(saveCheckIn).toHaveBeenCalledTimes(1)

    await act(async () => resolve({ data: { savedAt: SAVED_AT } }))
    expect(save).toHaveAttribute('aria-disabled', 'false')
    expect(save).toHaveFocus()
    expect(screen.getByText('Saved. No AI call.')).toBeInTheDocument()
  })
})
