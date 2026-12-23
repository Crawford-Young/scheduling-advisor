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
  baseTitle: 'Gym push',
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

async function pick(user: ReturnType<typeof userEvent.setup>, ...titles: string[]): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Merge series' }))
  for (const title of titles) await user.click(screen.getByRole('checkbox', { name: title }))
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
    expect(
      screen.getByText('Colour, place, sharing and reminder come from “Gym push”.'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('lists two sources on one weekday as two times of that day, each its own row', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const [push, pull] = PREVIEW.days
    vi.mocked(previewSeriesMerge).mockResolvedValue({
      data: { ...PREVIEW, days: [{ ...pull!, weekday: MONDAY }, push!] },
    })
    const user = renderButton()
    await preview(user)
    expect(
      within(screen.getByRole('list', { name: 'The merged week' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Monday: Gym pull, 7:30 AM · 45m', 'Monday: Gym push, 6:00 PM · 60m'])
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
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

    const [, options] = vi.mocked(toast.success).mock.calls[0]!
    const action = options?.action as {
      readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void
    }
    act(() => action.onClick({} as MouseEvent<HTMLButtonElement>))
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
  function renderUndo(): ReturnType<typeof userEvent.setup> {
    const user = userEvent.setup()
    render(
      <main>
        <UndoMergeButton mergeId={MERGE_ID} title="Gym" />
      </main>,
    )
    return user
  }

  it('undoes the merge it names and refreshes the list', async () => {
    const user = renderUndo()
    const button = screen.getByRole('button', { name: 'Undo merge, Gym' })
    expect(button).toHaveClass('min-h-11')
    await user.click(button)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Merge undone'))
    expect(undoSeriesMerge).toHaveBeenCalledWith({ mergeId: MERGE_ID })
    expect(refreshMock).toHaveBeenCalledOnce()
  })

  it('says why when the merge can no longer be undone, or that it failed', async () => {
    vi.mocked(undoSeriesMerge).mockResolvedValueOnce({
      error: 'This merge can no longer be undone: the merged series was changed since.',
    })
    const user = renderUndo()
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'This merge can no longer be undone: the merged series was changed since.',
      ),
    )
    vi.mocked(undoSeriesMerge).mockRejectedValueOnce(new Error('network'))
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith('Could not undo the merge.'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows only the stale-build notice when the action is gone', async () => {
    vi.mocked(undoSeriesMerge).mockRejectedValue(new UnrecognizedActionError('gone'))
    const user = renderUndo()
    await user.click(screen.getByRole('button', { name: 'Undo merge, Gym' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toast.error).toHaveBeenCalledOnce()
  })

  it('has no axe violations in either theme', async () => {
    renderUndo()
    await expectNoViolationsInBothThemes()
  })
})
