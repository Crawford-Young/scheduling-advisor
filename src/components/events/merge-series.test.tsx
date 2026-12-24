import type { MouseEvent } from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { MAX_WEEKLY_TARGET } from '@/lib/schemas/tracking'
import { toast } from '@/lib/ui'
import { mergeSeries, previewSeriesMerge, undoSeriesMerge } from '@/server/actions/series-merge'
import type { SeriesMergePreview } from '@/server/core/series-merge'
import { MergeSeriesButton, UndoMergeButton, type MergeCandidate } from './merge-series'

const refreshMock = vi.fn()
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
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

const CANDIDATES: readonly MergeCandidate[] = [
  { id: PUSH, title: 'Gym push' },
  { id: PULL, title: 'Gym pull' },
  { id: LEGS, title: 'Leg day' },
]

const PREVIEW: SeriesMergePreview = {
  name: 'Gym',
  days: [
    {
      weekday: MONDAY,
      sourceId: PUSH,
      sourceTitle: 'Gym push',
      title: 'Gym push',
      startMinutes: SIX_PM,
      durationMin: 60,
    },
    {
      weekday: WEDNESDAY,
      sourceId: PULL,
      sourceTitle: 'Gym pull',
      title: 'Gym pull',
      startMinutes: HALF_PAST_SEVEN,
      durationMin: 45,
    },
  ],
  moving: 3,
  fixedMoving: 1,
  refusals: [],
  replaced: { base: '“Gym push”', places: [], reminders: [] },
  keptMeasures: [],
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
  for (const title of titles) await user.click(screen.getByRole('checkbox', { name: title }))
}

async function preview(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await pick(user, 'Gym push', 'Gym pull')
  await user.click(screen.getByRole('button', { name: 'Preview' }))
  return screen.findByRole('textbox', { name: 'Name' })
}

const KEEPS = 'A session with stricter sharing keeps it.'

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
    await user.click(screen.getByRole('checkbox', { name: 'Gym pull' }))
    expect(previewButton).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: 'Gym push' }))
    expect(previewButton).toBeEnabled()
    await user.click(previewButton)
    // In the list's order, not the order they were picked in.
    expect(previewSeriesMerge).toHaveBeenCalledWith({ seriesIds: [PUSH, PULL] })
  })

  it('lets no more series be picked than a merge takes', async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      id: `00000000-0000-4000-8000-00000000010${i}`,
      title: `Habit ${i + 1}`,
    }))
    const user = renderButton(many)
    await pick(user, ...many.slice(0, 7).map((row) => row.title))
    expect(screen.getByRole('checkbox', { name: 'Habit 8' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Habit 7' })).toBeEnabled()
    await user.click(screen.getByRole('checkbox', { name: 'Habit 7' }))
    expect(screen.getByRole('checkbox', { name: 'Habit 8' })).toBeEnabled()
  })

  it('previews the name, the merged week and the sessions that move', async () => {
    const user = renderButton()
    const name = await preview(user)
    expect(name).toHaveValue('Gym')
    const week = screen.getByRole('list', { name: 'The merged week' })
    expect(
      within(week)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Monday: Gym push, 6:00 PM · 60m', 'Wednesday: Gym pull, 7:30 AM · 45m'])
    expect(
      screen.getByText(
        '3 upcoming sessions move to the merged series. 1 is fixed and keeps its day and time.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Past sessions, and ones already done or checked in, stay where they are and count toward ' +
          'the merged series.',
      ),
    ).toBeInTheDocument()
    // Nothing differs, so nothing changes on any series.
    expect(
      screen.getByText(
        'Sessions already planned keep their colour, place and reminder. Ones planned after ' +
          'the merge take them from ' +
          '“Gym push”.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Tracking, fixed and gear are each on for the whole merged series, moving sessions ' +
          'included, if any of these series has it. If any has a weekly target, the targets add ' +
          `up (to at most ${MAX_WEEKLY_TARGET}), and a series without one adds its number of days.`,
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        `Sharing for sessions that move and new ones: Private, as in each series. ${KEEPS}`,
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      'Check the merged series, then merge. You can undo it until you change it, or a check-in ' +
        'changes its plan.',
    )
    expect(screen.queryByText(/That changes/)).toBeNull()
    expect(screen.queryByText(/\bevents?\b/i)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    {
      places: ['“Pull day”'],
      reminders: ['“Pull day”', '“Leg day”'],
      line: 'That changes the place on “Pull day” and the reminder on “Pull day” and “Leg day”.',
    },
    {
      places: ['“Pull day”', '“Leg day”'],
      reminders: ['“Pull day”', '“Leg day”'],
      line: 'That changes the place and reminder on “Pull day” and “Leg day”.',
    },
    { places: ['“Pull day”'], reminders: [], line: 'That changes the place on “Pull day”.' },
    {
      places: ['“Gym” (Wednesday)', '“Leg day”'],
      reminders: [],
      line: 'That changes the place on “Gym” (Wednesday) and “Leg day”.',
    },
    { places: [], reminders: ['“Leg day”'], line: 'That changes the reminder on “Leg day”.' },
    {
      places: [],
      reminders: ['“Pull day”', '“Leg day”', '“Swim”'],
      line: 'That changes the reminder on “Pull day”, “Leg day” and “Swim”.',
    },
  ])('names what the first series changes: $line', async ({ places, reminders, line }) => {
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: { ...PREVIEW, replaced: { base: '“Gym” (Monday)', places, reminders } },
    })
    const user = renderButton()
    await preview(user)
    expect(
      screen.getByText(
        `Sessions already planned keep their colour, place and reminder. Ones planned after the merge take them from “Gym” (Monday). ${line}`,
      ),
    ).toBeInTheDocument()
  })

  it.each([
    { name: 'no line when no goal is asked two measures', keptMeasures: [], lines: [] },
    {
      name: 'one line for one goal',
      keptMeasures: [{ goal: 'Strength', measure: 'Push reps', from: '“Push day”' }],
      lines: ['“Strength” asks for “Push reps” at check-in, from “Push day”.'],
    },
    {
      name: 'a line each, in the order given, for two goals of one title',
      keptMeasures: [
        { goal: 'Strength', measure: 'Push reps', from: '“Push day”' },
        { goal: 'Strength', measure: 'Chin-ups', from: '“Pull day”' },
      ],
      lines: [
        '“Strength” asks for “Push reps” at check-in, from “Push day”.',
        '“Strength” asks for “Chin-ups” at check-in, from “Pull day”.',
      ],
    },
  ])('names the measure each goal keeps: $name', async ({ keptMeasures, lines }) => {
    vi.mocked(previewSeriesMerge).mockResolvedValue({ data: { ...PREVIEW, keptMeasures } })
    const user = renderButton()
    await preview(user)
    expect(screen.queryAllByText(/ at check-in/).map((line) => line.textContent)).toEqual(lines)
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
        `Sharing for sessions that move and new ones: Private, the strictest of each setting. ${KEEPS}`,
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
        `Sharing for sessions that move and new ones: Friends (place hidden, description shown), the strictest of each setting. ${KEEPS}`,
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
        `Sharing for sessions that move and new ones: Public (place shown, description hidden), as in each series. ${KEEPS}`,
      ),
    ).toBeInTheDocument()

    vi.mocked(previewSeriesMerge).mockResolvedValueOnce({
      data: { ...PREVIEW, sharing: { ...PREVIEW.sharing, visibility: 'busy', mixed: true } },
    })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(
      await screen.findByText(
        `Sharing for sessions that move and new ones: Busy (time only), the strictest of each setting. ${KEEPS}`,
      ),
    ).toBeInTheDocument()
  })

  it('says so when nothing moves, and in 24-hour time when asked', async () => {
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: { ...PREVIEW, moving: 0, fixedMoving: 0 },
    })
    const user = renderButton(CANDIDATES, true)
    await preview(user)
    expect(screen.getByText('No upcoming sessions move.')).toBeInTheDocument()
    expect(screen.getByText('Monday: Gym push, 18:00 · 60m')).toBeInTheDocument()
  })

  it.each([
    { moving: 1, fixedMoving: 0, line: '1 upcoming session moves to the merged series.' },
    {
      moving: 1,
      fixedMoving: 1,
      line: '1 upcoming session moves to the merged series. It is fixed and keeps its day and time.',
    },
    { moving: 4, fixedMoving: 0, line: '4 upcoming sessions move to the merged series.' },
    {
      moving: 4,
      fixedMoving: 2,
      line: '4 upcoming sessions move to the merged series. 2 are fixed and keep their day and time.',
    },
  ])('counts $moving moving, $fixedMoving fixed', async ({ moving, fixedMoving, line }) => {
    vi.mocked(previewSeriesMerge).mockResolvedValue({ data: { ...PREVIEW, moving, fixedMoving } })
    await preview(renderButton())
    expect(screen.getByText(line)).toBeInTheDocument()
  })

  it('refuses, and says why, when the series cannot merge', async () => {
    const refusals = [
      '“Gym push” and “Gym pull” both fall on Monday.',
      '“Gym pull” comes from Google Calendar.',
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
    // The reasons come first, and nothing describes a merge that cannot happen.
    const name = screen.getByRole('textbox', { name: 'Name' })
    expect(alert.compareDocumentPosition(name)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.getByRole('list', { name: 'The merged week' })).toBeInTheDocument()
    expect(
      screen.queryByText(/upcoming session|fixed|Past sessions|already planned|Sharing|check-in/),
    ).toBeNull()
    expect(dialog()).toHaveAccessibleDescription(
      'Nothing changes. Go back to pick other series, or change these first.',
    )
  })

  it('lists each session of a refused week, and each reason, though two read the same', async () => {
    const [monday] = PREVIEW.days
    const twice = '“Gym” (Monday) comes from Google Calendar.'
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: {
        ...PREVIEW,
        days: [monday!, { ...monday!, sourceId: PULL, startMinutes: HALF_PAST_SEVEN }],
        refusals: [twice, twice],
      },
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const user = renderButton()
    await preview(user)
    expect(
      within(screen.getByRole('list', { name: 'The merged week' })).getAllByRole('listitem'),
    ).toHaveLength(2)
    expect(within(screen.getByRole('alert')).getAllByRole('listitem')).toHaveLength(2)
    // React warns when two keys match.
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('shows no week heading when a refused merge has no days', async () => {
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: { ...PREVIEW, days: [], refusals: ['“Gym push” doesn’t repeat on set weekdays.'] },
    })
    const user = renderButton()
    await preview(user)
    expect(screen.queryByText('The merged week')).toBeNull()
    expect(screen.queryByRole('list', { name: 'The merged week' })).toBeNull()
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
    expect(screen.getByRole('checkbox', { name: 'Gym push' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Merge series' }))
    expect(screen.getByRole('checkbox', { name: 'Gym push' })).toHaveAttribute(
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
    rerender(<Page series={[{ id: MERGED, title: 'Gym' }, CANDIDATES[2]!]} mergedRow />)
    expect(screen.getByRole('button', { name: 'Merge series' })).toHaveFocus()
  })

  it('moves focus to the merged series’ Undo merge once Merge series is gone', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page series={CANDIDATES.slice(0, 2)} mergedRow={false} />)
    await preview(user)
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page series={[{ id: MERGED, title: 'Gym' }]} mergedRow />)
    expect(screen.queryByRole('button', { name: 'Merge series' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Undo merge, Upper body' })).toHaveFocus()
  })

  it('brings focus back to Merge series after the toast’s Undo', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Page series={CANDIDATES.slice(0, 2)} mergedRow={false} />)
    await preview(user)
    await user.click(screen.getByRole('button', { name: 'Merge' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<Page series={[{ id: MERGED, title: 'Gym' }]} mergedRow />)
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
    const first = await screen.findByRole('checkbox', { name: 'Gym push' })
    first.focus()
    await user.keyboard(' ')
    await user.tab()
    await user.keyboard(' ')
    expect(screen.getByRole('checkbox', { name: 'Gym pull' })).toHaveAttribute(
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

  it('puts focus on the preview, so a second Enter does not merge, and Back on the picks', async () => {
    const user = renderButton()
    await pick(user, 'Gym push', 'Gym pull')
    screen.getByRole('button', { name: 'Preview' }).focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('textbox', { name: 'Name' })
    expect(screen.getByRole('group', { name: 'Merge preview' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(mergeSeries).not.toHaveBeenCalled()
    await user.tab()
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus()

    screen.getByRole('button', { name: 'Back' }).focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('group', { name: 'Series to merge' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(dialog()).toBeInTheDocument()
    await user.tab()
    expect(screen.getByRole('checkbox', { name: 'Gym push' })).toHaveFocus()
  })

  it('scrolls inside itself when it is taller than the screen, each step from its top', async () => {
    const user = renderButton()
    await pick(user, 'Gym push', 'Gym pull')
    dialog().scrollTop = 100
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('textbox', { name: 'Name' })
    expect(dialog().scrollTop).toBe(0)
    dialog().scrollTop = 100
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(dialog().scrollTop).toBe(0)
    expect(dialog()).toHaveClass('max-h-[85dvh]', 'overflow-y-auto', 'max-w-[calc(100vw-2rem)]')
    expect(dialog()).toHaveClass('sm:max-w-md')
  })

  it('gives every control a 44px target', async () => {
    const user = renderButton()
    expect(screen.getByRole('button', { name: 'Merge series' })).toHaveClass('min-h-11')
    await pick(user, 'Gym push', 'Gym pull')
    expect(screen.getByText('Gym push', { selector: 'label' })).toHaveClass('min-h-11')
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
      data: {
        ...PREVIEW,
        keptMeasures: [{ goal: 'Strength', measure: 'Push reps', from: '“Push day”' }],
        refusals: ['“Gym pull” comes from Google Calendar.'],
      },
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
        'series with your changes, but tracking and fixed turn off again where the merge turned ' +
        'them on. Sharing you changed since the merge can come back stricter than before it. ' +
        'Upcoming sessions the merged series made are made again without your ' +
        'changes, unless done or checked in. Check-ins go back ' +
        'with their sessions.',
    )
    expect(within(confirm).getByRole('button', { name: 'Undo merge' })).toBeInTheDocument()
    expect(within(confirm).getByRole('button', { name: 'Keep merged' })).toBeInTheDocument()
    expect(confirm).toHaveClass('max-h-[85dvh]', 'overflow-y-auto')
    expect(undoSeriesMerge).not.toHaveBeenCalled()
  })

  it('says gear added to the merged series moves to Other, when that series uses gear', async () => {
    const user = renderUndo(true)
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Undo merge of “Gym”?' })
    expect(confirm).toHaveAccessibleDescription(
      'The series you merged come back. Sessions moved in the merge go back to their own ' +
        'series with your changes, but tracking and fixed turn off again where the merge turned ' +
        'them on. Sharing you changed since the merge can come back stricter than before it. ' +
        'Upcoming sessions the merged series made are made again without your ' +
        'changes, unless done or checked in. Check-ins go back ' +
        'with their sessions. Gear you added to “Gym” moves to Other.',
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
    const { rerender } = render(<Page series={[{ id: MERGED, title: 'Gym' }]} mergedRow />)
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
      error:
        'This merge can no longer be undone: you changed the merged series, or a check-in changed its plan.',
    })
    const user = renderUndo()
    await undoFromRow(user)
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'This merge can no longer be undone: you changed the merged series, or a check-in changed its plan.',
      ),
    )
    vi.mocked(undoSeriesMerge).mockRejectedValueOnce(new Error('network'))
    await undoFromRow(user)
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith('Could not undo the merge.'))
    expect(refreshMock).not.toHaveBeenCalled()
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
