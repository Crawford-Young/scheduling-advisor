import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionRoute } from '@/lib/schemas/session-plan'
import { initialItemDraft, type ItemDraft } from '@/lib/check-in-draft'
import { saveCheckIn } from '@/server/actions/check-ins'
import { logCheckInMeasures } from '@/server/actions/check-in-measures'
import {
  BLANK_MEASURE_DRAFT,
  checkInMeasureFields,
  type MeasureDrafts,
} from '@/lib/goals/check-in-measures'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { useCheckInSave } from './use-check-in-save'

vi.mock('@/server/actions/check-ins', () => ({ saveCheckIn: vi.fn() }))
vi.mock('@/server/actions/check-in-measures', () => ({ logCheckInMeasures: vi.fn() }))

const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const SAVED_AT = '2026-12-01T09:00:00.000Z'
const GENERAL = 'Could not save the check-in. Try again.'
const MEASURES_FAILED = 'Checked in, but the goal values did not save. Try again.'
const DISTANCE_ID = '2c9d4a1e-6f3b-4d8a-9e7c-1b5a3f2d4c6e'

const FIELDS = checkInMeasureFields(
  [
    {
      id: DISTANCE_ID,
      name: 'Run distance',
      dimension: 'distance',
      freeUnit: null,
      saved: null,
    },
  ],
  DEFAULT_UNIT_PREFS,
)
const EIGHT_KM: MeasureDrafts = { [DISTANCE_ID]: { ...BLANK_MEASURE_DRAFT, amount: '8' } }

const ROUTE: SessionRoute = {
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

const UNSET: readonly ItemDraft[] = ROUTE.items.map((item) => initialItemDraft(item, undefined))
const CHOSEN: readonly ItemDraft[] = [
  { ...UNSET[0]!, status: 'done' },
  { ...UNSET[1]!, status: 'skipped' },
]
const HALF: readonly ItemDraft[] = [CHOSEN[0]!, UNSET[1]!]

interface Props {
  readonly drafts: readonly ItemDraft[]
  readonly editCount: number
  readonly routeClean?: boolean
  readonly measureDrafts?: MeasureDrafts
  readonly savedMeasures?: MeasureDrafts
}

function setup(initial: Props) {
  const onSaved = vi.fn()
  const onItemProblem = vi.fn()
  const onMeasuresSaved = vi.fn()
  const hook = renderHook(
    ({ drafts, editCount, routeClean, measureDrafts, savedMeasures }: Props) =>
      useCheckInSave({
        eventId: EVENT_ID,
        route: ROUTE,
        drafts,
        editCount,
        routeClean: routeClean ?? false,
        measures: { fields: FIELDS, drafts: measureDrafts ?? {}, saved: savedMeasures ?? {} },
        onSaved,
        onItemProblem,
        onMeasuresSaved,
      }),
    { initialProps: initial },
  )
  return { ...hook, onSaved, onItemProblem, onMeasuresSaved }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (reason: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type SaveResult = Awaited<ReturnType<typeof saveCheckIn>>

beforeEach(() => {
  vi.mocked(saveCheckIn).mockReset()
  vi.mocked(saveCheckIn).mockResolvedValue({ data: { savedAt: SAVED_AT } })
  vi.mocked(logCheckInMeasures).mockReset()
  vi.mocked(logCheckInMeasures).mockResolvedValue({ data: { saved: 1 } })
})

describe('useCheckInSave', () => {
  it('saves the built results on the route, with no AI call, and reports the edit it saved at', async () => {
    const { result, onSaved } = setup({ drafts: CHOSEN, editCount: 4 })
    act(() => result.current.save())
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(4))
    expect(saveCheckIn).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      routeId: 'main',
      results: [
        {
          itemId: 'goblet',
          status: 'done',
          actual: { kind: 'sets', reps: [8, 8], weight: '25 lb' },
        },
        { itemId: 'walk', status: 'skipped' },
      ],
    })
    expect(result.current.error).toBeNull()
    expect(result.current.pending).toBe(false)
    expect(logCheckInMeasures).not.toHaveBeenCalled()
  })

  it('stops at a draft problem, names its item, and sends nothing', () => {
    const { result, onItemProblem } = setup({ drafts: HALF, editCount: 1 })
    act(() => result.current.save())
    expect(saveCheckIn).not.toHaveBeenCalled()
    expect(result.current.error).toMatchObject({
      text: 'Choose Done, Partly or Skipped for Walk.',
      itemId: 'walk',
    })
    expect(onItemProblem).toHaveBeenCalledWith('walk')
  })

  it('names no item for a whole-draft problem (numbers too large)', () => {
    const huge: readonly ItemDraft[] = [{ ...CHOSEN[0]!, values: ['8', '99999999'] }, CHOSEN[1]!]
    const { result, onItemProblem } = setup({ drafts: huge, editCount: 0 })
    act(() => result.current.save())
    expect(result.current.error).toMatchObject({
      text: 'Some numbers are too large to save.',
      itemId: null,
    })
    expect(onItemProblem).not.toHaveBeenCalled()
    expect(saveCheckIn).not.toHaveBeenCalled()
  })

  it('hides a problem on the next edit, and gives a repeat a new id', () => {
    const { result, rerender } = setup({ drafts: HALF, editCount: 1 })
    act(() => result.current.save())
    const first = result.current.error!.id
    act(() => result.current.save())
    expect(result.current.error!.id).not.toBe(first)
    rerender({ drafts: HALF, editCount: 2 })
    expect(result.current.error).toBeNull()
  })

  it("shows the server's own message, a general one for a non-string or thrown failure", async () => {
    const { result } = setup({ drafts: CHOSEN, editCount: 0 })
    vi.mocked(saveCheckIn).mockResolvedValueOnce({ error: 'This session has no time' })
    act(() => result.current.save())
    await waitFor(() => expect(result.current.error?.text).toBe('This session has no time'))
    expect(result.current.error?.itemId).toBeNull()

    vi.mocked(saveCheckIn).mockResolvedValueOnce({ error: { fieldErrors: {} } })
    await waitFor(() => expect(result.current.pending).toBe(false))
    act(() => result.current.save())
    await waitFor(() => expect(result.current.error?.text).toBe(GENERAL))

    vi.mocked(saveCheckIn).mockRejectedValueOnce(new Error('offline'))
    const before = result.current.error!.id
    await waitFor(() => expect(result.current.pending).toBe(false))
    act(() => result.current.save())
    await waitFor(() => expect(result.current.error?.id).not.toBe(before))
    expect(result.current.error?.text).toBe(GENERAL)
  })

  it('keeps a server error raised after an in-flight edit until the next edit', async () => {
    const answer = deferred<SaveResult>()
    vi.mocked(saveCheckIn).mockReturnValueOnce(answer.promise)
    const { result, rerender, onSaved } = setup({ drafts: CHOSEN, editCount: 0 })
    act(() => result.current.save())
    rerender({ drafts: CHOSEN, editCount: 1 })
    await act(async () => answer.resolve({ error: 'Event not found' }))
    expect(result.current.error?.text).toBe('Event not found')
    expect(onSaved).not.toHaveBeenCalled()
    rerender({ drafts: CHOSEN, editCount: 2 })
    expect(result.current.error).toBeNull()
  })

  it('keeps a thrown failure raised after an in-flight edit', async () => {
    const answer = deferred<SaveResult>()
    vi.mocked(saveCheckIn).mockReturnValueOnce(answer.promise)
    const { result, rerender } = setup({ drafts: CHOSEN, editCount: 0 })
    act(() => result.current.save())
    rerender({ drafts: CHOSEN, editCount: 1 })
    await act(async () => answer.reject(new Error('offline')))
    expect(result.current.error?.text).toBe(GENERAL)
  })

  it('reports a save made before an in-flight edit with its own edit count', async () => {
    const answer = deferred<SaveResult>()
    vi.mocked(saveCheckIn).mockReturnValueOnce(answer.promise)
    const { result, rerender, onSaved } = setup({ drafts: CHOSEN, editCount: 3 })
    act(() => result.current.save())
    rerender({ drafts: CHOSEN, editCount: 4 })
    await act(async () => answer.resolve({ data: { savedAt: SAVED_AT } }))
    expect(onSaved).toHaveBeenCalledWith(3)
  })

  it('ignores a second save while one is in flight', async () => {
    const answer = deferred<SaveResult>()
    vi.mocked(saveCheckIn).mockReturnValueOnce(answer.promise)
    const { result } = setup({ drafts: CHOSEN, editCount: 0 })
    act(() => result.current.save())
    expect(result.current.pending).toBe(true)
    act(() => result.current.save())
    expect(saveCheckIn).toHaveBeenCalledTimes(1)
    await act(async () => answer.resolve({ data: { savedAt: SAVED_AT } }))
    expect(result.current.pending).toBe(false)
  })

  it('clears the error on request (a route change)', () => {
    const { result } = setup({ drafts: HALF, editCount: 0 })
    act(() => result.current.save())
    expect(result.current.error).not.toBeNull()
    act(() => result.current.clear())
    expect(result.current.error).toBeNull()
  })

  describe('with goal values', () => {
    it('saves the check-in, then the changed values, and reports the drafts it sent', async () => {
      const { result, onSaved, onMeasuresSaved } = setup({
        drafts: CHOSEN,
        editCount: 2,
        measureDrafts: EIGHT_KM,
      })
      act(() => result.current.save())
      await waitFor(() => expect(onMeasuresSaved).toHaveBeenCalledWith(EIGHT_KM))
      expect(onSaved).toHaveBeenCalledWith(2)
      expect(saveCheckIn).toHaveBeenCalledTimes(1)
      expect(logCheckInMeasures).toHaveBeenCalledWith({
        eventId: EVENT_ID,
        entries: [{ measureId: DISTANCE_ID, value: 8, unit: 'km' }],
      })
      expect(vi.mocked(saveCheckIn).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(logCheckInMeasures).mock.invocationCallOrder[0]!,
      )
      expect(result.current.error).toBeNull()
    })

    it('sends only the values when the check-in is already saved as it is', async () => {
      const { result, onSaved, onMeasuresSaved } = setup({
        drafts: CHOSEN,
        editCount: 0,
        routeClean: true,
        measureDrafts: EIGHT_KM,
      })
      act(() => result.current.save())
      await waitFor(() => expect(onMeasuresSaved).toHaveBeenCalledWith(EIGHT_KM))
      expect(saveCheckIn).not.toHaveBeenCalled()
      expect(onSaved).not.toHaveBeenCalled()
    })

    it('re-saves a clean check-in when no value changed, as before', async () => {
      const { result, onSaved } = setup({
        drafts: CHOSEN,
        editCount: 0,
        routeClean: true,
        measureDrafts: EIGHT_KM,
        savedMeasures: EIGHT_KM,
      })
      act(() => result.current.save())
      await waitFor(() => expect(onSaved).toHaveBeenCalledWith(0))
      expect(logCheckInMeasures).not.toHaveBeenCalled()
    })

    it('refuses a negative value, names its measure, and sends nothing', () => {
      const { result, onSaved } = setup({
        drafts: CHOSEN,
        editCount: 1,
        measureDrafts: { [DISTANCE_ID]: { ...BLANK_MEASURE_DRAFT, amount: '-3' } },
      })
      act(() => result.current.save())
      expect(result.current.error).toMatchObject({
        text: 'Enter zero or more for Run distance',
        itemId: null,
        measureId: DISTANCE_ID,
      })
      expect(saveCheckIn).not.toHaveBeenCalled()
      expect(logCheckInMeasures).not.toHaveBeenCalled()
      expect(onSaved).not.toHaveBeenCalled()
    })

    it('sends no values when the check-in itself fails', async () => {
      vi.mocked(saveCheckIn).mockResolvedValueOnce({ error: 'Event not found' })
      const { result } = setup({ drafts: CHOSEN, editCount: 0, measureDrafts: EIGHT_KM })
      act(() => result.current.save())
      await waitFor(() => expect(result.current.error?.text).toBe('Event not found'))
      expect(logCheckInMeasures).not.toHaveBeenCalled()
    })

    it("keeps the saved check-in and shows the values' own failure", async () => {
      vi.mocked(logCheckInMeasures).mockResolvedValueOnce({
        error: 'You can only log today or an earlier day',
      })
      const { result, onSaved, onMeasuresSaved } = setup({
        drafts: CHOSEN,
        editCount: 5,
        measureDrafts: EIGHT_KM,
      })
      act(() => result.current.save())
      await waitFor(() =>
        expect(result.current.error?.text).toBe('You can only log today or an earlier day'),
      )
      expect(result.current.error?.measureId).toBeNull()
      expect(onSaved).toHaveBeenCalledWith(5)
      expect(onMeasuresSaved).not.toHaveBeenCalled()
    })

    it("marks the field the server's value refusal names", async () => {
      vi.mocked(logCheckInMeasures).mockResolvedValueOnce({
        error: 'Value out of range for Run distance',
        measureId: DISTANCE_ID,
      } as never)
      const { result } = setup({ drafts: CHOSEN, editCount: 2, measureDrafts: EIGHT_KM })
      act(() => result.current.save())
      await waitFor(() =>
        expect(result.current.error).toMatchObject({
          text: 'Value out of range for Run distance',
          measureId: DISTANCE_ID,
        }),
      )
    })

    it('shows a general values message for a non-string or thrown failure', async () => {
      vi.mocked(logCheckInMeasures).mockResolvedValueOnce({ error: { fieldErrors: {} } })
      const { result } = setup({ drafts: CHOSEN, editCount: 0, measureDrafts: EIGHT_KM })
      act(() => result.current.save())
      await waitFor(() => expect(result.current.error?.text).toBe(MEASURES_FAILED))

      vi.mocked(logCheckInMeasures).mockRejectedValueOnce(new Error('offline'))
      const before = result.current.error!.id
      await waitFor(() => expect(result.current.pending).toBe(false))
      act(() => result.current.save())
      await waitFor(() => expect(result.current.error?.id).not.toBe(before))
      expect(result.current.error?.text).toBe(MEASURES_FAILED)
    })
  })
})
