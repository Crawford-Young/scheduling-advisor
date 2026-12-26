import { describe, expect, it } from 'vitest'
import { findExerciseBlock, MAX_DETAILS_CHARS, type DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import { dropMarks, markEdited, planContent, samePlan, withOwnPlanFlag } from './edited-marks'

const HOLD_SEC = 30
const LONGER_HOLD_SEC = 45

const plank: SessionItem = {
  id: 'plank',
  name: 'Plank',
  dose: { kind: 'hold', holds: 3, holdSec: HOLD_SEC },
  cues: ['Ribs down'],
}
const squat: SessionItem = {
  id: 'squat',
  name: 'Squat',
  dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 90 },
  cues: [],
}
const longerPlank: SessionItem = {
  ...plank,
  dose: { kind: 'hold', holds: 3, holdSec: LONGER_HOLD_SEC },
}
const note: DetailBlock = { id: 'n', kind: 'note', text: 'Bring water', shared: false }

function marked(item: SessionItem): SessionItem {
  return { ...item, edited: true }
}

function block(items: readonly SessionItem[], id = 'ex', routeId = 'main'): DetailBlock {
  const plan: SessionPlan = { routes: [{ id: routeId, name: 'Main', items: [...items] }] }
  return { id, kind: 'exercise', plan, shared: false }
}

/** The items of the list's exercise block, all routes in order. */
function itemsOf(details: readonly DetailBlock[]): readonly SessionItem[] {
  return details.flatMap((entry) =>
    entry.kind === 'exercise' ? entry.plan.routes.flatMap((route) => route.items) : [],
  )
}

describe('markEdited', () => {
  it('leaves an unchanged item without a mark', () => {
    const result = markEdited([block([plank, squat])], [block([plank, squat])])

    expect(result).toStrictEqual([block([plank, squat])])
  })

  it('marks only the item that changed', () => {
    const result = markEdited([block([longerPlank, squat])], [block([plank, squat])])

    expect(itemsOf(result)).toStrictEqual([marked(longerPlank), squat])
  })

  it('marks a new item only', () => {
    const result = markEdited([block([plank, squat])], [block([plank])])

    expect(itemsOf(result)).toStrictEqual([plank, marked(squat)])
  })

  it('marks every item when nothing was stored to compare with', () => {
    expect(itemsOf(markEdited([block([plank, squat])], []))).toStrictEqual([
      marked(plank),
      marked(squat),
    ])
    expect(itemsOf(markEdited([block([plank])], [note]))).toStrictEqual([marked(plank)])
  })

  it('keeps the stored mark of an unchanged item, sent or not', () => {
    const stored = [block([marked(plank), squat])]

    expect(itemsOf(markEdited([block([plank, squat])], stored))).toStrictEqual([
      marked(plank),
      squat,
    ])
    expect(itemsOf(markEdited([block([marked(plank), squat])], stored))).toStrictEqual([
      marked(plank),
      squat,
    ])
  })

  it('drops a mark the caller sent on an unchanged, unmarked item', () => {
    const result = markEdited([block([marked(plank)])], [block([plank])])

    expect(itemsOf(result)).toStrictEqual([plank])
  })

  it.each<[string, SessionItem]>([
    ['name', { ...plank, name: 'Side plank' }],
    ['dose', longerPlank],
    ['cues', { ...plank, cues: ['Ribs down', 'Breathe'] }],
    ['variant', { ...plank, variant: 'On knees' }],
    [
      'diagram',
      { ...plank, diagram: { shapes: [{ kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10 }] } },
    ],
  ])('marks an item whose %s alone changed', (_field, changed) => {
    expect(itemsOf(markEdited([block([changed])], [block([plank])]))).toStrictEqual([
      marked(changed),
    ])
  })

  it('matches items by route and item id, not by position or block id', () => {
    const result = markEdited([block([squat, plank], 'other')], [block([plank, squat])])

    expect(itemsOf(result)).toStrictEqual([squat, plank])
  })

  it('treats the same item id on another route as new', () => {
    const result = markEdited([block([plank], 'ex', 'home')], [block([plank], 'ex', 'main')])

    expect(itemsOf(result)).toStrictEqual([marked(plank)])
  })

  it('ignores key order and keys that are present but undefined', () => {
    const reordered: SessionItem = {
      cues: ['Ribs down'],
      dose: { holdSec: HOLD_SEC, holds: 3, kind: 'hold' },
      name: 'Plank',
      id: 'plank',
      variant: undefined,
    }

    const [item] = itemsOf(markEdited([block([reordered])], [block([plank])]))

    expect(item).not.toHaveProperty('edited')
  })

  const withDose = (dose: SessionItem['dose']): SessionItem => ({ ...plank, dose })
  const pushUps = { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 30 } as const
  const circuitOf = (perSide?: boolean): SessionItem =>
    withDose({
      kind: 'circuit',
      rounds: 2,
      parts: [{ id: 'part', name: 'Push-ups', dose: { ...pushUps, perSide } }],
    })
  const drawn = (emphasis?: boolean): SessionItem => ({
    ...plank,
    diagram: { shapes: [{ kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10, emphasis }] },
  })
  const OFF_FLAGS: readonly [string, SessionItem, SessionItem, SessionItem][] = [
    [
      'a dose per side',
      withDose({ ...pushUps, perSide: false }),
      withDose(pushUps),
      withDose({ ...pushUps, perSide: true }),
    ],
    ['a circuit part per side', circuitOf(false), circuitOf(), circuitOf(true)],
    ['an emphasised shape', drawn(false), drawn(), drawn(true)],
  ]

  it.each(OFF_FLAGS)('takes %s switched off and left out as the same', (_flag, off, absent) => {
    expect(itemsOf(markEdited([block([absent])], [block([off])]))).toStrictEqual([absent])
    expect(itemsOf(markEdited([block([off])], [block([absent])]))).toStrictEqual([off])
  })

  it.each(OFF_FLAGS)('marks %s switched on or off', (_flag, off, absent, on) => {
    expect(itemsOf(markEdited([block([on])], [block([absent])]))).toStrictEqual([marked(on)])
    expect(itemsOf(markEdited([block([off])], [block([on])]))).toStrictEqual([marked(off)])
    expect(itemsOf(markEdited([block([absent])], [block([on])]))).toStrictEqual([marked(absent)])
  })

  it('marks what differs from the list the person started from, though stored already', () => {
    const now = [block([longerPlank, squat])]

    expect(itemsOf(markEdited(now, now, [block([plank, squat])]))).toStrictEqual([
      marked(longerPlank),
      squat,
    ])
    expect(itemsOf(markEdited(now, now, []))).toStrictEqual([marked(longerPlank), marked(squat)])
  })

  it('still marks what differs from the stored list, whatever the person started from', () => {
    const sent = [block([longerPlank, squat])]

    expect(itemsOf(markEdited(sent, [block([plank, marked(squat)])], sent))).toStrictEqual([
      marked(longerPlank),
      marked(squat),
    ])
  })

  it('leaves other blocks alone and adds none', () => {
    expect(markEdited([note], [block([plank])])).toStrictEqual([note])
    expect(markEdited([note, block([longerPlank])], [block([plank])])[0]).toStrictEqual(note)
    expect(markEdited([], [block([plank])])).toStrictEqual([])
  })

  it('leaves the marks out when they would take the list over its size limit', () => {
    const MARK_CHARS = ',"edited":true'.length
    const pad = (room: number): DetailBlock[] => {
      const list = [note, block([plank])]
      const text = 'x'.repeat(MAX_DETAILS_CHARS - room - JSON.stringify(list).length)
      return [
        { ...note, text: `${note.kind === 'note' ? note.text : ''}${text}` } as DetailBlock,
        list[1]!,
      ]
    }

    const fits = pad(MARK_CHARS)
    expect(itemsOf(markEdited(fits, []))).toStrictEqual([marked(plank)])
    const tooBig = pad(MARK_CHARS - 1)
    expect(markEdited(tooBig, [])).toStrictEqual(tooBig)
  })

  it('never mutates its inputs', () => {
    const sent = [block([marked(plank), longerPlank])]
    const stored = [block([marked(squat)])]
    const before = structuredClone({ sent, stored })

    markEdited(sent, stored)

    expect({ sent, stored }).toStrictEqual(before)
  })
})

describe('dropMarks', () => {
  it('removes the key from every item and changes nothing else', () => {
    const input = [note, block([marked(plank), squat])]
    const before = structuredClone(input)

    expect(dropMarks(input)).toStrictEqual([note, block([plank, squat])])
    expect(input).toStrictEqual(before)
  })
})

describe('samePlan', () => {
  const planOf = (...items: readonly SessionItem[]): SessionPlan => ({
    routes: [{ id: 'route-a', name: 'Main', items: [...items] }],
  })

  it('looks past the marks, on either side', () => {
    expect(samePlan(planOf(marked(plank)), planOf(plank))).toBe(true)
    expect(samePlan(planOf(plank), planOf(marked(plank)))).toBe(true)
  })

  it('tells apart another item, another order and another route name', () => {
    const plan = planOf(plank, squat)
    const [route] = plan.routes

    expect(samePlan(plan, planOf(plank))).toBe(false)
    expect(samePlan(plan, planOf(squat, plank))).toBe(false)
    expect(samePlan(plan, { routes: [{ ...route!, name: 'Other' }] })).toBe(false)
  })

  it('takes two missing plans as the same, and one missing as another', () => {
    expect(samePlan(null, null)).toBe(true)
    expect(samePlan(planOf(plank), null)).toBe(false)
  })

  it('has one text per plan, whatever its marks and the order of its keys', () => {
    const turned = Object.fromEntries(Object.entries(plank).toReversed()) as SessionItem
    expect(planContent(planOf(marked(turned), squat))).toBe(planContent(planOf(plank, squat)))
    expect(planContent(planOf(squat, plank))).not.toBe(planContent(planOf(plank, squat)))
  })
})

describe("the record of a session's own plan", () => {
  const own = (entry: DetailBlock): DetailBlock => ({ ...entry, ownPlan: true }) as DetailBlock
  const flags = (list: readonly DetailBlock[]) =>
    list.map((entry) => (entry.kind === 'exercise' ? entry.ownPlan : undefined))

  it('is dropped with the marks', () => {
    const result = dropMarks([note, own(block([marked(plank)]))])

    expect(result).toStrictEqual([note, block([plank])])
  })

  it('counts for nothing as a caller sends it', () => {
    const result = markEdited([own(block([plank]))], [block([plank])])

    expect(result).toStrictEqual([block([plank])])
  })

  it('stays as the stored list holds it', () => {
    const result = markEdited([block([plank])], [own(block([plank]))])

    expect(flags(result)).toEqual([true])
  })

  it('does not count in a comparison of plans', () => {
    const bare = block([plank])
    const flagged = own(bare)

    expect(samePlan(findExerciseBlock([flagged])!.plan, findExerciseBlock([bare])!.plan)).toBe(true)
  })

  it('is set on the exercise block alone', () => {
    expect(withOwnPlanFlag([note, block([plank])], true)).toStrictEqual([note, own(block([plank]))])
    expect(withOwnPlanFlag([block([plank])], undefined)).toStrictEqual([block([plank])])
  })

  it('goes without where it would take the list over the cap', () => {
    const filled = (text: string): DetailBlock[] => [
      { id: 'n', kind: 'note', text, shared: false },
      block([plank]),
    ]
    const full = filled('x'.repeat(MAX_DETAILS_CHARS - JSON.stringify(filled('')).length))
    expect(JSON.stringify(full)).toHaveLength(MAX_DETAILS_CHARS)

    expect(withOwnPlanFlag(full, true)).toStrictEqual(full)
  })
})
