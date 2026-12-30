import { useRef, useState, type ReactElement } from 'react'
import { useReducedMotion } from 'react-native-reanimated'
import { Button } from '@/components/Button'
import {
  applyWholeStatus,
  buildCheckInResults,
  initialItemDraft,
  type ItemDraft,
} from '@/pure/check-in-draft'
import type {
  ItemResult,
  ItemStatus,
  PlanItem,
  SessionCheckIn as StoredCheckIn,
} from '@/pure/types'
import { CheckInScreen, Problem, SectionTitle, type Scroller } from './CheckInScreen'
import { ChoiceRow } from './ChoiceRow'
import { ExerciseFields, STATUS_CHOICES } from './ExerciseFields'
import type { SaveSessionCheckIn } from './requests'
import { announce, useGuardedBack, useSaveOnce } from './useCheckInForm'

const QUESTION = 'How did it go?'
const NO_ANSWER = 'Choose Done, Partly or Skipped.'

/** The answers on the screen. Each exercise keeps its own status while Done or Skipped covers it. */
interface Entries {
  readonly whole: ItemStatus | null
  readonly drafts: readonly ItemDraft[]
}

/** The problem with the whole, and those of single exercises by their id. */
interface Problems {
  readonly whole: string | null
  readonly items: Readonly<Record<string, string>>
}

const NO_PROBLEMS: Problems = { whole: null, items: {} }

export interface SessionCheckInProps {
  /** The name of the event, under the heading. */
  readonly title?: string
  /** The exercises of the chosen route. */
  readonly items: readonly PlanItem[]
  readonly routeId: string
  /** The check-in the event already has, if any. */
  readonly saved: StoredCheckIn | null
  /** Ticked during the session. */
  readonly doneItemIds: readonly string[]
  readonly nowMs: () => number
  /** Resolves once the check-in is safely queued on the phone. */
  readonly onSave: (request: SaveSessionCheckIn) => Promise<void>
  readonly onBack: () => void
}

/** The answer the exercises add up to; none while nothing is known about any of them. */
function wholeOf(drafts: readonly ItemDraft[]): ItemStatus | null {
  const statuses = new Set(drafts.map((draft) => draft.status))
  return statuses.size > 1 ? 'partial' : ([...statuses][0] ?? null)
}

function initialEntries({
  items,
  routeId,
  saved,
  doneItemIds,
}: Pick<SessionCheckInProps, 'items' | 'routeId' | 'saved' | 'doneItemIds'>): Entries {
  const results: readonly ItemResult[] = saved?.routeId === routeId ? saved.results : []
  const drafts = items.map((item) => {
    const draft = initialItemDraft(
      item,
      results.find((result) => result.itemId === item.id),
    )
    // A tick is newer than what was saved before.
    return doneItemIds.includes(item.id) ? { ...draft, status: 'done' as const } : draft
  })
  return { whole: wholeOf(drafts), drafts }
}

/** The drafts as they would be sent. */
function answered({ whole, drafts }: Entries): readonly ItemDraft[] {
  return whole === 'done' || whole === 'skipped' ? applyWholeStatus(drafts, whole) : drafts
}

function build(
  items: readonly PlanItem[],
  entries: Entries,
): { readonly results: readonly ItemResult[] } | Problems {
  if (items.length > 0 && entries.whole === null) return { whole: NO_ANSWER, items: {} }
  const drafts = answered(entries)
  const all = buildCheckInResults(items, drafts)
  if ('results' in all) return all
  // One at a time, so that every exercise with a problem shows its own.
  const problems = items.flatMap((item, index) => {
    const one = buildCheckInResults([item], [drafts[index]!])
    return 'error' in one ? [[item.id, one.error] as const] : []
  })
  return problems.length === 0
    ? { whole: all.error, items: {} }
    : { whole: null, items: Object.fromEntries(problems) }
}

export function SessionCheckIn({
  title,
  items: latestItems,
  routeId,
  saved,
  doneItemIds,
  nowMs,
  onSave,
  onBack,
}: SessionCheckInProps): ReactElement {
  // Answers are matched to the steps by place, so the form stays with those it opened with.
  const [items] = useState(latestItems)
  const [initial] = useState(() => initialEntries({ items, routeId, saved, doneItemIds }))
  const [entries, setEntries] = useState(initial)
  const [problems, setProblems] = useState(NO_PROBLEMS)
  const { saving, failure, save } = useSaveOnce(onSave)
  const hasEntries = JSON.stringify(entries) !== JSON.stringify(initial)
  const goBack = useGuardedBack({ hasEntries, saving, onBack })
  const isMotionReduced = useReducedMotion()
  const scroll = useRef<Scroller>(null)
  const tops = useRef<Record<string, number>>({})

  const chooseWhole = (whole: ItemStatus): void => {
    setEntries((current) => ({ ...current, whole }))
    setProblems(NO_PROBLEMS)
  }

  const change = (at: number, id: string, part: Partial<ItemDraft>): void => {
    setEntries((current) => ({
      ...current,
      drafts: current.drafts.map((draft, index) => (index === at ? { ...draft, ...part } : draft)),
    }))
    setProblems(({ whole, items: { [id]: _solved, ...rest } }) => ({ whole, items: rest }))
  }

  const submit = (): void => {
    const checkedInAt = new Date(nowMs()).toISOString()
    const built = build(items, entries)
    if ('results' in built) {
      save({ kind: 'session', routeId, results: built.results, checkedInAt })
      return
    }
    setProblems(built)
    const first = items.find((item) => built.items[item.id] !== undefined)
    announce(first === undefined ? built.whole! : built.items[first.id]!)
    scroll.current?.scrollTo({
      y: first === undefined ? 0 : (tops.current[first.id] ?? 0),
      animated: !isMotionReduced,
    })
  }

  const drafts = answered(entries)

  return (
    <CheckInScreen
      heading="Check in"
      subtitle={title}
      onBack={goBack}
      scrollRef={scroll}
      footer={
        <>
          {failure === null ? null : <Problem text={failure} />}
          <Button
            size="large"
            label={saving ? 'Saving' : 'Save'}
            disabled={saving}
            onPress={submit}
          />
        </>
      }
    >
      <SectionTitle text={QUESTION} />
      <ChoiceRow
        label={QUESTION}
        choices={STATUS_CHOICES}
        value={entries.whole}
        large
        onChange={chooseWhole}
      />
      {problems.whole === null ? null : <Problem text={problems.whole} />}
      <SectionTitle text={entries.whole === 'skipped' ? 'Notes' : 'What you did'} />
      {items.map((item, index) => (
        <ExerciseFields
          key={item.id}
          item={item}
          draft={drafts[index]!}
          hasChoice={entries.whole === 'partial'}
          problem={problems.items[item.id]}
          onChange={(part) => change(index, item.id, part)}
          onLayout={({ nativeEvent }) => {
            tops.current[item.id] = nativeEvent.layout.y
          }}
        />
      ))}
    </CheckInScreen>
  )
}
