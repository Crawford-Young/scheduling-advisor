import type { MouseEvent } from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { toast } from '@/lib/ui'
import { mergeSeries, previewSeriesMerge, undoSeriesMerge } from '@/server/actions/series-merge'
import type { SeriesMergePreview } from '@/server/core/series-merge'
import { seriesActionsRow, seriesTableRow } from '../../../tests/mocks/events-table-fixtures'
import { EventCard } from './event-card'
import { MergeSeriesButton, UndoMergeButton, type MergeCandidate } from './merge-series'

const refreshMock = vi.fn()
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn() }))
// The row's own edit and delete wiring is tested with its hooks.
vi.mock('@/components/habits/use-row-actions', () => ({
  useSeriesActions: () => ({ isPending: false, openEdit: vi.fn(), openDelete: vi.fn() }),
  useEventActions: vi.fn(),
}))
vi.mock('@/server/actions/series-merge', () => ({
  previewSeriesMerge: vi.fn(),
  mergeSeries: vi.fn(),
  undoSeriesMerge: vi.fn(),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: vi.fn(), success: vi.fn() },
}))

const PUSH = '00000000-0000-4000-8000-000000000001'
const PULL = '00000000-0000-4000-8000-000000000002'
const LEGS = '00000000-0000-4000-8000-000000000003'
const MERGED = '00000000-0000-4000-8000-0000000000aa'
const MERGE_ID = '00000000-0000-4000-8000-0000000000bb'
const MONDAY = 1
const WEDNESDAY = 3
const SIX_PM = 1080
const HALF_PAST_SEVEN = 450

/** A series to pick: Mon, Wed, Fri at 7:00 AM for 30 minutes unless told otherwise. */
function candidate(
  id: string,
  title: string,
  overrides: Partial<MergeCandidate['series']> = {},
  zoneNote: string | null = null,
): MergeCandidate {
  return { series: seriesActionsRow({ id, title, ...overrides }), zoneNote }
}

const CANDIDATES: readonly MergeCandidate[] = [
  candidate(PUSH, 'Gym push'),
  candidate(PULL, 'Gym pull'),
  candidate(LEGS, 'Leg day'),
]

const PREVIEW: SeriesMergePreview = {
  name: 'Gym',
  baseTitle: 'Gym push',
  days: [
    {
      weekday: MONDAY,
      sourceId: PUSH,
      sourceTitle: 'Gym push',
      title: 'Gym push',
      startMinutes: SIX_PM,
      durationMin: 60,
      description: null,
    },
    {
      weekday: WEDNESDAY,
      sourceId: PULL,
      sourceTitle: 'Gym pull',
      title: 'Gym pull',
      startMinutes: HALF_PAST_SEVEN,
      durationMin: 45,
      description: null,
    },
  ],
  moving: 3,
  fixedMoving: 1,
  notices: [],
  refusals: [],
  sharing: {
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    mixed: false,
  },
}

const THEMES = ['dark', 'light'] as const

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(previewSeriesMerge).mockResolvedValue({ data: PREVIEW })
  vi.mocked(mergeSeries).mockResolvedValue({ data: { seriesId: MERGED, mergeId: MERGE_ID } })
  vi.mocked(undoSeriesMerge).mockResolvedValue({ data: { seriesIds: [PUSH, PULL] } })
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

// An open dialog is checked on its own: the body also holds Radix's focus-guard
// sentinels, which axe flags in happy-dom (aria-hidden-focus), as other suites note.
async function expectNoViolationsInBothThemes(
  root: () => Element = () => document.body,
): Promise<void> {
  for (const theme of THEMES) {
    document.documentElement.className = theme
    expect(await axe(root())).toHaveNoViolations()
  }
}

const dialog = (): HTMLElement => screen.getByRole('dialog')

function renderButton(
  series: readonly MergeCandidate[] = CANDIDATES,
  use24h = false,
): ReturnType<typeof userEvent.setup> {
  const user = userEvent.setup()
  render(
    <main>
      <MergeSeriesButton series={series} use24h={use24h} />
    </main>,
  )
  return user
}

interface PageProps {
  readonly series: readonly MergeCandidate[]
  /** Whether the merged series' row, with its Undo merge, is on the list. */
  readonly mergedRow: boolean
}

/** The Events page as far as merging goes: the header's button and a merged row. */
function Page({ series, mergedRow }: PageProps): React.JSX.Element {
  return (
    <main>
      <MergeSeriesButton series={series} use24h={false} />
      {mergedRow && <UndoMergeButton mergeId={MERGE_ID} title="Upper body" usesGear={false} />}
    </main>
  )
}

/** Clicks the merge toast's Undo, as sonner calls it. */
function clickToastUndo(): void {
  const [, options] = vi.mocked(toast.success).mock.calls[0]!
  const action = options?.action as {
    readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void
  }
  act(() => action.onClick({} as MouseEvent<HTMLButtonElement>))
}

async function pick(user: ReturnType<typeof userEvent.setup>, ...titles: string[]): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Merge series' }))
  for (const title of titles) {
    await user.click(screen.getByRole('checkbox', { name: new RegExp(`^${title}`) }))
  }
}

async function preview(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await pick(user, 'Gym push', 'Gym pull')
  await user.click(screen.getByRole('button', { name: 'Preview' }))
  return screen.findByRole('textbox', { name: 'Name' })
}

describe('MergeSeriesButton', () => {
  it('is not offered with fewer than two series to merge', () => {
    renderButton([CANDIDATES[0]!])
    expect(screen.queryByRole('button', { name: 'Merge series' })).toBeNull()
  })

  it('lists every series to pick, and previews only once two are picked', async () => {
    const user = renderButton()
    await pick(user)
    const dialog = screen.getByRole('dialog', { name: 'Merge series' })
    expect(
      within(dialog)
        .getAllByRole('checkbox')
        .map((box) => box.getAttribute('aria-checked')),
    ).toEqual(['false', 'false', 'false'])
    const previewButton = within(dialog).getByRole('button', { name: 'Preview' })
    expect(previewButton).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: /^Gym pull/ }))
    expect(previewButton).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: /^Gym push/ }))
    expect(previewButton).toBeEnabled()
    await user.click(previewButton)
    // In the list's order, not the order they were picked in.
    expect(previewSeriesMerge).toHaveBeenCalledWith({ seriesIds: [PUSH, PULL] })
  })

  it('tells same-named series apart by their days and time, as their rows do', async () => {
    const slots = [{ slot: 1, startMinutes: 1080, durationMin: 45, weekdays: [1] }]
    const user = renderButton([
      candidate(PUSH, 'Gym'),
      candidate(PULL, 'Gym', { weekdays: [2] }, 'Los Angeles time'),
      candidate(LEGS, 'Gym', { slots, until: '2027-08-01T12:00:00.000Z' }),
    ])
    await pick(user)
    expect(
      screen.getByRole('checkbox', { name: 'Gym Mon, Wed, Fri · 7:00 AM · 30m' }),
    ).toBeEnabled()
    await user.click(
      screen.getByRole('checkbox', {
        name: 'Gym Every Tuesday · 7:00 AM · 30m · Los Angeles time',
      }),
    )
    await user.click(
      screen.getByRole('checkbox', { name: /^Gym Mon, Wed, Fri · .*6:00 PM.* · ends 8\/1\/2027$/ }),
    )
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(previewSeriesMerge).toHaveBeenCalledWith({ seriesIds: [PULL, LEGS] })
  })

  it('writes those times on the 24-hour clock for a person who reads it', async () => {
    const user = userEvent.setup()
    render(<MergeSeriesButton series={CANDIDATES} use24h />)
    await pick(user)
    expect(
      screen.getByRole('checkbox', { name: 'Leg day Mon, Wed, Fri · 7:00 · 30m' }),
    ).toBeVisible()
  })

  it('lets no more series be picked than a merge takes', async () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      candidate(`00000000-0000-4000-8000-00000000010${i}`, `Habit ${i + 1}`),
    )
    const user = renderButton(many)
    await pick(user, ...many.slice(0, 7).map((row) => row.series.title))
    expect(screen.getByRole('checkbox', { name: /^Habit 8/ })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: /^Habit 7/ })).toBeEnabled()
    await user.click(screen.getByRole('checkbox', { name: /^Habit 7/ }))
    expect(screen.getByRole('checkbox', { name: /^Habit 8/ })).toBeEnabled()
  })

  it('previews the name, the merged week and the events that move', async () => {
    const user = renderButton()
    const name = await preview(user)
    expect(name).toHaveValue('Gym')
    const week = screen.getByRole('list', { name: 'The merged week' })
    expect(
      within(week)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Monday: Gym push, 6:00 PM · 60m', 'Wednesday: Gym pull, 7:30 AM · 45m'])
    expect(screen.getByText('3 upcoming events move to the merged series.')).toBeInTheDocument()
    expect(
      screen.getByText('1 fixed event moves with them. Merging confirms its move.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Past events and check-ins stay where they are and count toward the merged series.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByText('Colour, place and reminder come from “Gym push”.')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Tracking, fixed and gear are each on for the whole merged series if any of these series ' +
          'has it. If any has a weekly target, the targets add up, and a series without one adds ' +
          'its number of days. Events already planned keep their own tracking and fixed settings.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Sharing of upcoming sessions: Private, as in each series.'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('tells what to know first as a list, right under the name, and blocks nothing for it', async () => {
    const notices = ['“Walk” came from Google Calendar.', '“Bills” repeats every month.']
    vi.mocked(previewSeriesMerge).mockResolvedValue({ data: { ...PREVIEW, notices } })
    const user = renderButton()
    const name = await preview(user)
    const list = screen.getByRole('list', { name: 'Good to know' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(notices)
    const week = screen.getByRole('list', { name: 'The merged week' })
    expect(name.compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(list.compareDocumentPosition(week)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled()
    await expectNoViolationsInBothThemes(dialog)
  })

  it('shows no heading over an empty list, nor a week for a pattern that has none', async () => {
    vi.mocked(previewSeriesMerge).mockResolvedValue({ data: { ...PREVIEW, days: [] } })
    const user = renderButton()
    await preview(user)
    expect(screen.queryByText('Good to know')).toBeNull()
    expect(screen.queryByText('The merged week')).toBeNull()
  })

  it('shows under a day the description it keeps, clamped, and nothing for a day with none', async () => {
    const [push, pull] = PREVIEW.days
    const long = `Bench\n${'x'.repeat(300)}`
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: {
        ...PREVIEW,
        days: [
          { ...push!, description: long },
          { ...pull!, description: '  ' },
        ],
      },
    })
    const user = renderButton()
    await preview(user)
    const [first, second] = within(
      screen.getByRole('list', { name: 'The merged week' }),
    ).getAllByRole('listitem')
    const shown = within(first!).getByText(long, { normalizer: (text) => text })
    expect(shown).toHaveClass('line-clamp-2', 'text-muted-foreground')
    expect(second!.children).toHaveLength(0)
    expect(second).toHaveTextContent('Wednesday: Gym pull, 7:30 AM · 45m')
  })

  it('shows a description without the blank lines around it', async () => {
    const [push, pull] = PREVIEW.days
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: { ...PREVIEW, days: [{ ...push!, description: '\n\n\n  Warm up first\n' }, pull!] },
    })
    const user = renderButton()
    await preview(user)
    const [first] = within(screen.getByRole('list', { name: 'The merged week' })).getAllByRole(
      'listitem',
    )
    expect(first!.querySelector('p')!.textContent).toBe('Warm up first')
  })

  it('opens each step at its top, however far the last one was scrolled', async () => {
    const user = renderButton()
    await pick(user, 'Gym push', 'Gym pull')
    dialog().scrollTop = 200
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('textbox', { name: 'Name' })
    expect(dialog().scrollTop).toBe(0)
    expect(dialog()).toHaveFocus()
    dialog().scrollTop = 150
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(dialog().scrollTop).toBe(0)
    expect(dialog()).toHaveFocus()
  })

  it('keeps a long preview inside the screen: it scrolls, with the phone gutter', async () => {
    const user = renderButton()
    await preview(user)
    expect(screen.getByRole('dialog')).toHaveClass(
      'max-w-[calc(100vw-2rem)]',
      'max-h-[calc(100dvh-2rem)]',
      'overflow-y-auto',
      'sm:max-w-md',
    )
  })

  it('lists two series on one weekday apart', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const [push, pull] = PREVIEW.days
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: { ...PREVIEW, days: [push!, { ...pull!, weekday: MONDAY }] },
    })
    const user = renderButton()
    await preview(user)
    const week = screen.getByRole('list', { name: 'The merged week' })
    expect(
      within(week)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Monday: Gym push, 6:00 PM · 60m', 'Monday: Gym pull, 7:30 AM · 45m'])
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  it('says plainly what the merged series shares when the series differ', async () => {
    vi.mocked(previewSeriesMerge).mockResolvedValueOnce({
      data: {
        ...PREVIEW,
        sharing: {
          visibility: 'private',
          locationVisible: false,
          descriptionVisible: false,
          mixed: true,
        },
      },
    })
    const user = renderButton()
    await preview(user)
    expect(
      screen.getByText(
        'Sharing of upcoming sessions: Private, the strictest of the series merged.',
      ),
    ).toBeInTheDocument()

    vi.mocked(previewSeriesMerge).mockResolvedValueOnce({
      data: {
        ...PREVIEW,
        sharing: {
          visibility: 'friends',
          locationVisible: false,
          descriptionVisible: true,
          mixed: true,
        },
      },
    })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(
      await screen.findByText(
        'Sharing of upcoming sessions: Friends (place hidden, description shown), the strictest of the series merged.',
      ),
    ).toBeInTheDocument()

    vi.mocked(previewSeriesMerge).mockResolvedValueOnce({
      data: {
        ...PREVIEW,
        sharing: {
          visibility: 'public',
          locationVisible: true,
          descriptionVisible: false,
          mixed: false,
        },
      },
    })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(
      await screen.findByText(
        'Sharing of upcoming sessions: Public (place shown, description hidden), as in each series.',
      ),
    ).toBeInTheDocument()

    vi.mocked(previewSeriesMerge).mockResolvedValueOnce({
      data: { ...PREVIEW, sharing: { ...PREVIEW.sharing, visibility: 'busy', mixed: true } },
    })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(
      await screen.findByText(
        'Sharing of upcoming sessions: Busy (time only), the strictest of the series merged.',
      ),
    ).toBeInTheDocument()
  })

  it('says so when nothing, or nothing fixed, moves, and in 24-hour time when asked', async () => {
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: { ...PREVIEW, moving: 0, fixedMoving: 0 },
    })
    const user = renderButton(CANDIDATES, true)
    await preview(user)
    expect(screen.getByText('No upcoming events move.')).toBeInTheDocument()
    expect(screen.getByText('No fixed events move.')).toBeInTheDocument()
    expect(screen.getByText('Monday: Gym push, 18:00 · 60m')).toBeInTheDocument()
  })

  it('counts one upcoming event and several fixed ones in their own words', async () => {
    vi.mocked(previewSeriesMerge).mockResolvedValueOnce({
      data: { ...PREVIEW, moving: 1, fixedMoving: 0 },
    })
    const user = renderButton()
    await preview(user)
    expect(screen.getByText('1 upcoming event moves to the merged series.')).toBeInTheDocument()

    vi.mocked(previewSeriesMerge).mockResolvedValueOnce({
      data: { ...PREVIEW, moving: 4, fixedMoving: 2 },
    })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(
      await screen.findByText('2 fixed events move with them. Merging confirms their move.'),
    ).toBeInTheDocument()
  })

  it('refuses, and says why, when the series cannot merge', async () => {
    const refusals = [
      '“Gym push” and “Gym pull” both fall on Monday.',
      '“Gym pull” follows Google Calendar.',
      '“Gym pull” hasn’t started yet. Merge it once it starts.',
    ]
    vi.mocked(previewSeriesMerge).mockResolvedValue({ data: { ...PREVIEW, refusals } })
    const user = renderButton()
    await preview(user)
    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('These series can’t be merged:')).toBeInTheDocument()
    expect(
      within(alert)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(refusals)
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled()
  })

  it('merges under the name given, closes, and offers Undo in its toast', async () => {
    const user = renderButton()
    const name = await preview(user)
    await user.clear(name)
    await user.type(name, '  Upper body  ')
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(mergeSeries).toHaveBeenCalledWith({ seriesIds: [PUSH, PULL], title: 'Upper body' })
    expect(refreshMock).toHaveBeenCalledOnce()
    expect(toast.success).toHaveBeenCalledWith('Merged into “Upper body”', {
      action: { label: 'Undo', onClick: expect.any(Function) },
    })

    clickToastUndo()
    // Right after the merge, its Undo asks nothing more.
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('Merge undone'))
    expect(undoSeriesMerge).toHaveBeenCalledWith({ mergeId: MERGE_ID })
    expect(refreshMock).toHaveBeenCalledTimes(2)
  })

  it('will not merge under a blank name', async () => {
    const user = renderButton()
    const name = await preview(user)
    await user.clear(name)
    await user.type(name, '   ')
    expect(screen.getByRole('button', { name: 'Merge' })).toBeDisabled()
  })

  it('keeps the dialog open and says why when the merge is refused', async () => {
    vi.mocked(mergeSeries).mockResolvedValue({
      error: 'These series changed since you looked. Try the merge again.',
    })
    const user = renderButton()
    await preview(user)
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'These series changed since you looked. Try the merge again.',
    )
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says the preview failed, in its own words or plain ones', async () => {
    vi.mocked(previewSeriesMerge).mockResolvedValueOnce({ error: 'Series not found' })
    const user = renderButton()
    await pick(user, 'Gym push', 'Gym pull')
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Series not found')

    vi.mocked(previewSeriesMerge).mockRejectedValueOnce(new Error('network'))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Could not preview this merge.'),
    )
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull()
  })

  it('shows only the stale-build notice when the action is gone', async () => {
    vi.mocked(previewSeriesMerge).mockRejectedValue(new UnrecognizedActionError('gone'))
    const user = renderButton()
    await pick(user, 'Gym push', 'Gym pull')
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows only the stale-build notice when the merge action is gone, or a plain failure', async () => {
    vi.mocked(mergeSeries).mockRejectedValueOnce(new UnrecognizedActionError('gone'))
    const user = renderButton()
    await preview(user)
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(screen.queryByRole('alert')).toBeNull()

    vi.mocked(mergeSeries).mockRejectedValueOnce(new Error('network'))
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not merge these series.')
  })

  it('goes back to the picks, kept, and starts fresh when opened again', async () => {
    const user = renderButton()
    await preview(user)
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('checkbox', { name: /^Gym push/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Merge series' }))
    expect(screen.getByRole('checkbox', { name: /^Gym push/ })).toHaveAttribute(
      'aria-checked',
      'false',
    )
  })

  it('hands focus back to Merge series when the dialog closes', async () => {
    const user = renderButton()
    const opener = screen.getByRole('button', { name: 'Merge series' })
    await pick(user)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(opener).toHaveFocus()
    await pick(user)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(opener).toHaveFocus()
  })

  it('keeps focus on Merge series after a merge while it is still offered', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page series={CANDIDATES} mergedRow={false} />)
    await preview(user)
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page series={[candidate(MERGED, 'Gym'), CANDIDATES[2]!]} mergedRow />)
    expect(screen.getByRole('button', { name: 'Merge series' })).toHaveFocus()
  })

  // The real row: its Undo merge is there only once the row is opened.
  it.each([
    [false, 'Events, Upper body'],
    [true, 'Undo merge, Upper body'],
  ])(
    'moves focus into the merged row once Merge series is gone (opened: %s)',
    async (open, focused) => {
      const user = userEvent.setup()
      const merged = seriesTableRow({
        undoMergeId: MERGE_ID,
        series: seriesActionsRow({ id: MERGED, title: 'Upper body' }),
      })
      const page = (series: readonly MergeCandidate[], listed: boolean): React.JSX.Element => (
        <main>
          <MergeSeriesButton series={series} use24h={false} />
          {listed && (
            <ul>
              <EventCard
                row={merged}
                use24h={false}
                shareDetailsByDefault
                timeZone="UTC"
                seriesEvents={{ open, panel: null, onToggle: vi.fn() }}
              />
            </ul>
          )}
        </main>
      )
      const { rerender } = render(page(CANDIDATES.slice(0, 2), false))
      await preview(user)
      await user.click(screen.getByRole('button', { name: 'Merge' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      rerender(page([candidate(MERGED, 'Gym')], true))
      expect(screen.queryByRole('button', { name: 'Merge series' })).toBeNull()
      expect(screen.getByRole('button', { name: focused })).toHaveFocus()
    },
  )

  // Past chosen alone lists no running series, so no merged row.
  it('moves focus to the Past group when the merged row is not listed', async () => {
    const user = userEvent.setup()
    const page = (series: readonly MergeCandidate[]): React.JSX.Element => (
      <main>
        <MergeSeriesButton series={series} use24h={false} />
        <section id="events-past" tabIndex={-1} aria-label="Past" />
      </main>
    )
    const { rerender } = render(page(CANDIDATES.slice(0, 2)))
    await preview(user)
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(page([candidate(MERGED, 'Gym')]))
    expect(screen.getByRole('region', { name: 'Past' })).toHaveFocus()
  })

  it('brings focus back to Merge series after the toast’s Undo', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page series={CANDIDATES.slice(0, 2)} mergedRow={false} />)
    await preview(user)
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page series={[candidate(MERGED, 'Gym')]} mergedRow />)
    // The toast's Undo held focus; sonner removes it once clicked.
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    clickToastUndo()
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('Merge undone'))
    rerender(<Page series={CANDIDATES.slice(0, 2)} mergedRow={false} />)
    expect(screen.getByRole('button', { name: 'Merge series' })).toHaveFocus()
  })

  it('works from the keyboard alone', async () => {
    const user = renderButton()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Merge series' })).toHaveFocus()
    await user.keyboard('{Enter}')
    const first = await screen.findByRole('checkbox', { name: /^Gym push/ })
    first.focus()
    await user.keyboard(' ')
    await user.tab()
    await user.keyboard(' ')
    expect(screen.getByRole('checkbox', { name: /^Gym pull/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    screen.getByRole('button', { name: 'Preview' }).focus()
    await user.keyboard('{Enter}')
    const name = await screen.findByRole('textbox', { name: 'Name' })
    name.focus()
    screen.getByRole('button', { name: 'Merge' }).focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(mergeSeries).toHaveBeenCalledOnce())
  })

  it('gives every control a 44px target', async () => {
    const user = renderButton()
    expect(screen.getByRole('button', { name: 'Merge series' })).toHaveClass('min-h-11')
    await pick(user, 'Gym push', 'Gym pull')
    expect(screen.getByText('Gym push').closest('label')).toHaveClass('min-h-11')
    for (const name of ['Cancel', 'Preview']) {
      expect(screen.getByRole('button', { name })).toHaveClass('min-h-11')
    }
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('textbox', { name: 'Name' })
    for (const name of ['Back', 'Merge']) {
      expect(screen.getByRole('button', { name })).toHaveClass('min-h-11')
    }
  })

  it('has no axe violations in either theme, picking or previewing', async () => {
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: { ...PREVIEW, refusals: ['“Gym pull” follows Google Calendar.'] },
    })
    const user = renderButton()
    await expectNoViolationsInBothThemes()
    await pick(user, 'Gym push', 'Gym pull')
    await expectNoViolationsInBothThemes(dialog)
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('textbox', { name: 'Name' })
    await expectNoViolationsInBothThemes(dialog)
  })
})

describe('UndoMergeButton', () => {
  function renderUndo(usesGear = false): ReturnType<typeof userEvent.setup> {
    const user = userEvent.setup()
    render(
      <main>
        <UndoMergeButton mergeId={MERGE_ID} title="Gym" usesGear={usesGear} />
      </main>,
    )
    return user
  }

  /** Asks to undo from the row, then answers the confirm with `answer`. */
  async function undoFromRow(
    user: ReturnType<typeof userEvent.setup>,
    answer: 'Undo merge' | 'Keep merged' = 'Undo merge',
  ): Promise<void> {
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: answer }))
  }

  it('asks first, saying plainly what an undo brings back and what it loses', async () => {
    const user = renderUndo()
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Undo merge of “Gym”?' })
    expect(confirm).toHaveAccessibleDescription(
      'The series you merged come back. Sessions moved in the merge go back to their own ' +
        'series, changes included. Upcoming sessions the merged series made are made again, so ' +
        'changes to those are lost. Events you added to it move to one of the series that come ' +
        'back.',
    )
    expect(within(confirm).getByRole('button', { name: 'Undo merge' })).toBeInTheDocument()
    expect(within(confirm).getByRole('button', { name: 'Keep merged' })).toBeInTheDocument()
    expect(undoSeriesMerge).not.toHaveBeenCalled()
  })

  it('says gear added to the merged series moves to Other, when that series uses gear', async () => {
    const user = renderUndo(true)
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Undo merge of “Gym”?' })
    expect(confirm).toHaveAccessibleDescription(
      'The series you merged come back. Sessions moved in the merge go back to their own ' +
        'series, changes included. Upcoming sessions the merged series made are made again, so ' +
        'changes to those are lost. Events you added to it move to one of the series that come ' +
        'back. Gear you added to it moves to Other.',
    )
  })

  it('keeps the merge, and hands focus back to the row, on Keep merged', async () => {
    const user = renderUndo()
    await undoFromRow(user, 'Keep merged')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(undoSeriesMerge).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Undo merge, Gym' })).toHaveFocus()
  })

  it('undoes the merge it names once confirmed, and refreshes the list', async () => {
    const user = renderUndo()
    const button = screen.getByRole('button', { name: 'Undo merge, Gym' })
    expect(button).toHaveClass('min-h-11')
    await undoFromRow(user)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Merge undone'))
    expect(undoSeriesMerge).toHaveBeenCalledWith({ mergeId: MERGE_ID })
    expect(refreshMock).toHaveBeenCalledOnce()
  })

  it('hands focus to Merge series once the undone row is gone', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page series={[candidate(MERGED, 'Gym')]} mergedRow />)
    await user.click(screen.getByRole('button', { name: 'Undo merge, Upper body' }))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo merge' }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Merge undone'))
    rerender(<Page series={CANDIDATES.slice(0, 2)} mergedRow={false} />)
    expect(screen.getByRole('button', { name: 'Merge series' })).toHaveFocus()
  })

  it('says why when the merge can no longer be undone, or that it failed', async () => {
    vi.mocked(undoSeriesMerge).mockResolvedValueOnce({
      error: 'This merge can no longer be undone: the merged series was changed since.',
    })
    const user = renderUndo()
    await undoFromRow(user)
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'This merge can no longer be undone: the merged series was changed since.',
      ),
    )
    // The row may offer an undo that is gone: the list is read again.
    expect(refreshMock).toHaveBeenCalledOnce()
    vi.mocked(undoSeriesMerge).mockRejectedValueOnce(new Error('network'))
    await undoFromRow(user)
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith('Could not undo the merge.'))
    expect(refreshMock).toHaveBeenCalledOnce()
  })

  it('shows only the stale-build notice when the action is gone', async () => {
    vi.mocked(undoSeriesMerge).mockRejectedValue(new UnrecognizedActionError('gone'))
    const user = renderUndo()
    await undoFromRow(user)
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toast.error).toHaveBeenCalledOnce()
  })

  it('gives the confirm’s buttons a 44px target', async () => {
    const user = renderUndo()
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    const confirm = await screen.findByRole('alertdialog')
    for (const name of ['Undo merge', 'Keep merged']) {
      expect(within(confirm).getByRole('button', { name })).toHaveClass('min-h-11')
    }
  })

  it('has no axe violations in either theme, closed or asking', async () => {
    const user = renderUndo()
    await expectNoViolationsInBothThemes()
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    const confirm = await screen.findByRole('alertdialog')
    await expectNoViolationsInBothThemes(() => confirm)
  })
})
