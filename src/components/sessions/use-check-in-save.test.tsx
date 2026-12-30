import { act, renderHook, waitFor } from '@testing-library/react'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckInResults, SessionRoute } from '@/lib/schemas/session-plan'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { CHECK_IN_SAVE_FAILED, MEASURES_SAVE_FAILED } from '@/lib/refusals'
import { initialItemDraft, type ItemDraft } from '@/lib/check-in-draft'
import { saveCheckInChanges } from '@/server/actions/check-ins'
import { logCheckInMeasures } from '@/server/actions/check-in-measures'
import {
  BLANK_MEASURE_DRAFT,
  checkInMeasureFields,
  type MeasureDrafts,
} from '@/lib/goals/check-in-measures'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { useCheckInSave } from './use-check-in-save'

vi.mock('@/server/actions/check-ins', () => ({ saveCheckInChanges: vi.fn() }))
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
/** What the server answers with: another page's note is in it. */
const STORED: CheckInResults = [
  { itemId: 'goblet', status: 'done', actual: { kind: 'sets', reps: [8, 8] }, note: 'Easy' },
  { itemId: 'walk', status: 'skipped' },
]
const HALF: readonly ItemDraft[] = [CHOSEN[0]!, UNSET[1]!]

const STORED_NOW = { routeId: 'main', results: STORED, updatedAt: SAVED_AT }

interface Props {
  readonly drafts: readonly ItemDraft[]
  readonly editCount: number
  readonly routeChanged?: boolean
  readonly routeClean?: boolean
  readonly measureDrafts?: MeasureDrafts
  readonly savedMeasures?: MeasureDrafts
}

const CHANGED = [{ itemId: 'goblet', fields: ['status'] }]

function setup(initial: Props) {
  const onStored = vi.fn()
  const onSend = vi.fn(() => onStored)
  const onItemProblem = vi.fn()
  const onMeasuresSaved = vi.fn()
  const hook = renderHook(
    ({ drafts, editCount, routeChanged, routeClean, measureDrafts, savedMeasures }: Props) =>
      useCheckInSave({
        eventId: EVENT_ID,
        route: ROUTE,
        routeChanged: routeChanged ?? false,
        drafts,
        changed: CHANGED,
        editCount,
        routeClean: routeClean ?? false,
        measures: { fields: FIELDS, drafts: measureDrafts ?? {}, saved: savedMeasures ?? {} },
        onSend,
        onItemProblem,
        onMeasuresSaved,
      }),
    { initialProps: initial },
  )
  return { ...hook, onSend, onStored, onItemProblem, onMeasuresSaved }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

type SaveResult = Awaited<ReturnType<typeof saveCheckInChanges>>

beforeEach(() => {
  vi.mocked(saveCheckInChanges).mockReset()
  vi.mocked(saveCheckInChanges).mockResolvedValue({ data: { savedAt: SAVED_AT, results: STORED } })
  vi.mocked(logCheckInMeasures).mockReset()
  vi.mocked(logCheckInMeasures).mockResolvedValue({ data: { saved: 1 } })
})

describe('useCheckInSave', () => {
  it('saves the built results on the route with what changed, and reports what is stored', async () => {
    const { result, onStored } = setup({ drafts: CHOSEN, editCount: 4 })
    act(() => result.current.save())
    await waitFor(() => expect(onStored).toHaveBeenCalledWith(STORED_NOW))
    expect(saveCheckInChanges).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      routeId: 'main',
      routeChanged: false,
      results: [
        {
          itemId: 'goblet',
          status: 'done',
          actual: { kind: 'sets', reps: [8, 8], weight: '25 lb' },
        },
        { itemId: 'walk', status: 'skipped' },
      ],
      changed: CHANGED,
    })
    expect(result.current.error).toBeNull()
    expect(result.current.pending).toBe(false)
    expect(logCheckInMeasures).not.toHaveBeenCalled()
  })

  it('says when the route was chosen here', async () => {
    const { result } = setup({ drafts: CHOSEN, editCount: 0, routeChanged: true })
    await act(async () => result.current.save())
    expect(saveCheckInChanges).toHaveBeenCalledWith(expect.objectContaining({ routeChanged: true }))
  })

  it.each([
    ['a refusal', () => Promise.resolve({ error: 'Not found' })],
    ['a refusal by field', () => Promise.resolve({ error: { eventId: ['Invalid'] } })],
    ['signed out', () => Promise.reject(new Error(SIGNED_OUT_ACTION_MESSAGE))],
    [
      'a page from an older build',
      () => Promise.reject(new UnrecognizedActionError('Server Action not found')),
    ],
  ])('can send again after %s', async (_label, answer) => {
    vi.mocked(saveCheckInChanges).mockImplementationOnce(answer as () => Promise<SaveResult>)
    const { result, onSend, onStored } = setup({ drafts: CHOSEN, editCount: 0 })
    await act(async () => result.current.save())
    expect(result.current).toMatchObject({ unsure: false, pending: false })
    expect(result.current.error).not.toBeNull()
    expect(onStored).not.toHaveBeenCalled()
    await act(async () => result.current.save())
    expect(onSend).toHaveBeenCalledTimes(2)
    expect(onStored.mock.calls).toEqual([[STORED_NOW]])
  })

  it.each([
    ['the call throws', () => Promise.reject(new Error('network'))],
    ['a step failed', () => Promise.resolve({ error: CHECK_IN_SAVE_FAILED })],
  ])('sends nothing more once the check-in may be stored: %s', async (_label, answer) => {
    vi.mocked(saveCheckInChanges).mockImplementationOnce(answer)
    const { result, onSend, onStored } = setup({
      drafts: CHOSEN,
      editCount: 0,
      measureDrafts: EIGHT_KM,
    })
    await act(async () => result.current.save())
    expect(result.current).toMatchObject({ unsure: true, pending: false, error: null })
    act(() => result.current.clear())
    await act(async () => result.current.save())
    expect(result.current.unsure).toBe(true)
    expect(onSend).toHaveBeenCalledOnce()
    expect(onStored).not.toHaveBeenCalled()
    expect(logCheckInMeasures).not.toHaveBeenCalled()
  })

  it('stops at a draft problem, names its item, and sends nothing', () => {
    const { result, onItemProblem } = setup({ drafts: HALF, editCount: 1 })
    act(() => result.current.save())
    expect(saveCheckInChanges).not.toHaveBeenCalled()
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
    expect(saveCheckInChanges).not.toHaveBeenCalled()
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

  it("shows the server's own message, a general one for a non-string one", async () => {
    const { result } = setup({ drafts: CHOSEN, editCount: 0 })
    vi.mocked(saveCheckInChanges).mockResolvedValueOnce({ error: 'This session has no time' })
    act(() => result.current.save())
    await waitFor(() => expect(result.current.error?.text).toBe('This session has no time'))
    expect(result.current.error?.itemId).toBeNull()

    vi.mocked(saveCheckInChanges).mockResolvedValueOnce({ error: { fieldErrors: {} } })
    await waitFor(() => expect(result.current.pending).toBe(false))
    act(() => result.current.save())
    await waitFor(() => expect(result.current.error?.text).toBe(GENERAL))
  })

  it('keeps a server error raised after an in-flight edit until the next edit', async () => {
    const answer = deferred<SaveResult>()
    vi.mocked(saveCheckInChanges).mockReturnValueOnce(answer.promise)
    const { result, rerender, onStored } = setup({ drafts: CHOSEN, editCount: 0 })
    act(() => result.current.save())
    rerender({ drafts: CHOSEN, editCount: 1 })
    await act(async () => answer.resolve({ error: 'Event not found' }))
    expect(result.current.error?.text).toBe('Event not found')
    expect(onStored).not.toHaveBeenCalled()
    rerender({ drafts: CHOSEN, editCount: 2 })
    expect(result.current.error).toBeNull()
  })

  it('reports a save made before an in-flight edit with its own edit count', async () => {
    const answer = deferred<SaveResult>()
    vi.mocked(saveCheckInChanges).mockReturnValueOnce(answer.promise)
    const { result, rerender, onStored } = setup({ drafts: CHOSEN, editCount: 3 })
    act(() => result.current.save())
    rerender({ drafts: CHOSEN, editCount: 4 })
    await act(async () => answer.resolve({ data: { savedAt: SAVED_AT, results: STORED } }))
    expect(onStored).toHaveBeenCalledWith(STORED_NOW)
  })

  it('ignores a second save while one is in flight', async () => {
    const answer = deferred<SaveResult>()
    vi.mocked(saveCheckInChanges).mockReturnValueOnce(answer.promise)
    const { result } = setup({ drafts: CHOSEN, editCount: 0 })
    act(() => result.current.save())
    expect(result.current.pending).toBe(true)
    act(() => result.current.save())
    expect(saveCheckInChanges).toHaveBeenCalledTimes(1)
    await act(async () => answer.resolve({ data: { savedAt: SAVED_AT, results: STORED } }))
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
      const { result, onStored, onMeasuresSaved } = setup({
        drafts: CHOSEN,
        editCount: 2,
        measureDrafts: EIGHT_KM,
      })
      act(() => result.current.save())
      await waitFor(() => expect(onMeasuresSaved).toHaveBeenCalledWith(EIGHT_KM))
      expect(onStored).toHaveBeenCalledWith(STORED_NOW)
      expect(saveCheckInChanges).toHaveBeenCalledTimes(1)
      expect(logCheckInMeasures).toHaveBeenCalledWith({
        eventId: EVENT_ID,
        entries: [{ measureId: DISTANCE_ID, value: 8, unit: 'km' }],
      })
      expect(vi.mocked(saveCheckInChanges).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(logCheckInMeasures).mock.invocationCallOrder[0]!,
      )
      expect(result.current.error).toBeNull()
    })

    it('sends only the values when the check-in is already saved as it is', async () => {
      const { result, onStored, onMeasuresSaved } = setup({
        drafts: CHOSEN,
        editCount: 0,
        routeClean: true,
        measureDrafts: EIGHT_KM,
      })
      act(() => result.current.save())
      await waitFor(() => expect(onMeasuresSaved).toHaveBeenCalledWith(EIGHT_KM))
      expect(saveCheckInChanges).not.toHaveBeenCalled()
      expect(onStored).not.toHaveBeenCalled()
    })

    it('re-saves a clean check-in when no value changed, as before', async () => {
      const { result, onStored } = setup({
        drafts: CHOSEN,
        editCount: 0,
        routeClean: true,
        measureDrafts: EIGHT_KM,
        savedMeasures: EIGHT_KM,
      })
      act(() => result.current.save())
      await waitFor(() => expect(onStored).toHaveBeenCalledWith(STORED_NOW))
      expect(logCheckInMeasures).not.toHaveBeenCalled()
    })

    it('refuses a negative value, names its measure, and sends nothing', () => {
      const { result, onStored } = setup({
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
      expect(saveCheckInChanges).not.toHaveBeenCalled()
      expect(logCheckInMeasures).not.toHaveBeenCalled()
      expect(onStored).not.toHaveBeenCalled()
    })

    it('sends no values when the check-in itself fails', async () => {
      vi.mocked(saveCheckInChanges).mockResolvedValueOnce({ error: 'Event not found' })
      const { result } = setup({ drafts: CHOSEN, editCount: 0, measureDrafts: EIGHT_KM })
      act(() => result.current.save())
      await waitFor(() => expect(result.current.error?.text).toBe('Event not found'))
      expect(logCheckInMeasures).not.toHaveBeenCalled()
    })

    it("keeps the saved check-in and shows the values' own failure", async () => {
      vi.mocked(logCheckInMeasures).mockResolvedValueOnce({
        error: 'You can only log today or an earlier day',
      })
      const { result, onStored, onMeasuresSaved } = setup({
        drafts: CHOSEN,
        editCount: 5,
        measureDrafts: EIGHT_KM,
      })
      act(() => result.current.save())
      await waitFor(() =>
        expect(result.current.error?.text).toBe('You can only log today or an earlier day'),
      )
      expect(result.current.error?.measureId).toBeNull()
      expect(onStored).toHaveBeenCalledWith(STORED_NOW)
      expect(onMeasuresSaved).not.toHaveBeenCalled()
    })

    it("marks the field the server's value refusal names", async () => {
      vi.mocked(logCheckInMeasures).mockResolvedValueOnce({
        error: 'Value out of range for Run distance',
        measureId: DISTANCE_ID,
      })
      const { result } = setup({ drafts: CHOSEN, editCount: 2, measureDrafts: EIGHT_KM })
      act(() => result.current.save())
      await waitFor(() =>
        expect(result.current.error).toMatchObject({
          text: 'Value out of range for Run distance',
          measureId: DISTANCE_ID,
        }),
      )
    })

    it('shows a general values message for a non-string failure, and can send again', async () => {
      vi.mocked(logCheckInMeasures).mockResolvedValueOnce({ error: { fieldErrors: {} } })
      const { result, onMeasuresSaved } = setup({
        drafts: CHOSEN,
        editCount: 0,
        measureDrafts: EIGHT_KM,
      })
      await act(async () => result.current.save())
      expect(result.current.error?.text).toBe(MEASURES_FAILED)
      await act(async () => result.current.save())
      expect(onMeasuresSaved).toHaveBeenCalledWith(EIGHT_KM)
    })

    it.each([
      ['the call throws', () => Promise.reject(new Error('network'))],
      ['the write failed', () => Promise.resolve({ error: MEASURES_SAVE_FAILED })],
    ])('sends nothing more once a value may be stored: %s', async (_label, answer) => {
      vi.mocked(logCheckInMeasures).mockImplementationOnce(answer)
      const { result, onStored, onMeasuresSaved } = setup({
        drafts: CHOSEN,
        editCount: 0,
        measureDrafts: EIGHT_KM,
      })
      await act(async () => result.current.save())
      expect(result.current).toMatchObject({ unsure: true, error: null })
      expect(onStored).toHaveBeenCalledWith(STORED_NOW)
      await act(async () => result.current.save())
      expect(saveCheckInChanges).toHaveBeenCalledOnce()
      expect(logCheckInMeasures).toHaveBeenCalledOnce()
      expect(onMeasuresSaved).not.toHaveBeenCalled()
    })
  })
})
