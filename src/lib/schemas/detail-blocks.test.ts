import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { reportMessage } from '@/lib/report-error'
import {
  detailBlocksSchema,
  findExerciseBlock,
  MAX_DETAIL_BLOCKS,
  MAX_DETAILS_CHARS,
  parseModelDetailBlocks,
  parseStoredDetails,
} from './detail-blocks'
import { MAX_DIAGRAM_LABELS, MAX_DIAGRAM_SHAPES, exerciseDiagramSchema } from './exercise-diagram'
import { PUSH_UP_DIAGRAM } from './exercise-diagram.fixtures'
import { MAX_ROUTES, sessionPlanSchema } from './session-plan'

const PLAN = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [{ id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }],
    },
  ],
}

const NOTE = { id: 'n1', kind: 'note', text: 'Bring water', shared: false }
const CHECKLIST = {
  id: 'c1',
  kind: 'checklist',
  label: 'Bring',
  items: [{ id: 'i1', text: 'Passport', done: false }],
  shared: false,
}
const LINK = {
  id: 'l1',
  kind: 'link',
  label: 'Agenda',
  url: 'https://example.com/agenda',
  shared: false,
}
const EXERCISE = { id: 'x1', kind: 'exercise', plan: PLAN, shared: true }

const BAD_DIAGRAM = { shapes: [{ kind: 'blob' }] }

function planWithDiagram(diagram: unknown): unknown {
  return {
    routes: [
      {
        id: 'main',
        name: 'Main',
        items: [
          { id: 'sq', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [], diagram },
        ],
      },
    ],
  }
}

function ok(value: unknown): boolean {
  return detailBlocksSchema.safeParse(value).success
}

describe('detailBlocksSchema — accepted forms', () => {
  it('accepts an empty list', () => {
    expect(ok([])).toBe(true)
  })

  it('accepts one block of each kind, in order, unchanged', () => {
    const list = [NOTE, CHECKLIST, LINK, EXERCISE]
    const r = detailBlocksSchema.safeParse(list)
    expect(r.success).toBe(true)
    expect(r.success && r.data).toEqual(list)
  })

  it('accepts a checked checklist item and a note of exactly 2000 characters', () => {
    expect(ok([{ ...CHECKLIST, items: [{ id: 'i1', text: 'x', done: true }] }])).toBe(true)
    expect(ok([{ ...NOTE, text: 'a'.repeat(2000) }])).toBe(true)
  })

  it('accepts a checklist of 1 and of 50 items', () => {
    const items = (n: number): unknown[] =>
      Array.from({ length: n }, (_, i) => ({ id: `i${i}`, text: `t${i}`, done: false }))
    expect(ok([{ ...CHECKLIST, items: items(1) }])).toBe(true)
    expect(ok([{ ...CHECKLIST, items: items(50) }])).toBe(true)
  })

  it('accepts exactly 20 blocks', () => {
    expect(MAX_DETAIL_BLOCKS).toBe(20)
    const list = Array.from({ length: 20 }, (_, i) => ({ ...NOTE, id: `n${i}` }))
    expect(ok(list)).toBe(true)
  })
})

describe('detailBlocksSchema — rejections (never stripping)', () => {
  it('rejects an unknown kind', () => {
    expect(ok([{ id: 'x', kind: 'mystery' }])).toBe(false)
  })

  it('rejects an extra key on every kind', () => {
    for (const block of [NOTE, CHECKLIST, LINK, EXERCISE]) {
      expect(ok([{ ...block, extra: 1 }])).toBe(false)
    }
    expect(ok([{ ...CHECKLIST, items: [{ id: 'i1', text: 't', done: false, extra: 1 }] }])).toBe(
      false,
    )
  })

  it('rejects a missing id', () => {
    expect(ok([{ kind: NOTE.kind, text: NOTE.text }])).toBe(false)
  })

  it('rejects every non-https link', () => {
    for (const url of [
      'http://example.com',
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      '/relative/path',
      'example.com',
      'https//broken',
      'not a url',
      '',
      'ftp://example.com',
    ]) {
      expect(ok([{ ...LINK, url }])).toBe(false)
    }
  })

  it('rejects an empty link label', () => {
    expect(ok([{ ...LINK, label: '' }])).toBe(false)
  })

  it('rejects whitespace-only, empty and over-long notes', () => {
    expect(ok([{ ...NOTE, text: '   \n\t ' }])).toBe(false)
    expect(ok([{ ...NOTE, text: '' }])).toBe(false)
    expect(ok([{ ...NOTE, text: 'a'.repeat(2001) }])).toBe(false)
  })

  it('rejects a checklist with 0 and 51 items', () => {
    const items = (n: number): unknown[] =>
      Array.from({ length: n }, (_, i) => ({ id: `i${i}`, text: `t${i}`, done: false }))
    expect(ok([{ ...CHECKLIST, items: items(0) }])).toBe(false)
    expect(ok([{ ...CHECKLIST, items: items(51) }])).toBe(false)
  })

  it('rejects an empty checklist label or item text', () => {
    expect(ok([{ ...CHECKLIST, label: '' }])).toBe(false)
    expect(ok([{ ...CHECKLIST, items: [{ id: 'i1', text: '', done: false }] }])).toBe(false)
  })

  it('rejects a non-boolean done', () => {
    expect(ok([{ ...CHECKLIST, items: [{ id: 'i1', text: 't', done: 'yes' }] }])).toBe(false)
  })

  it('rejects duplicate block ids', () => {
    expect(ok([NOTE, { ...LINK, id: NOTE.id }])).toBe(false)
  })

  it('rejects duplicate checklist item ids within one checklist, but allows reuse across lists', () => {
    const dup = [
      { id: 'same', text: 'a', done: false },
      { id: 'same', text: 'b', done: false },
    ]
    expect(ok([{ ...CHECKLIST, items: dup }])).toBe(false)
    const other = { ...CHECKLIST, id: 'c2' }
    expect(ok([CHECKLIST, other])).toBe(true)
  })

  it('rejects two exercise blocks', () => {
    expect(ok([EXERCISE, { ...EXERCISE, id: 'x2' }])).toBe(false)
  })

  it('rejects an exercise block whose plan is invalid', () => {
    expect(ok([{ ...EXERCISE, plan: { routes: [] } }])).toBe(false)
  })

  it('rejects 21 blocks', () => {
    const list = Array.from({ length: MAX_DETAIL_BLOCKS + 1 }, (_, i) => ({ ...NOTE, id: `n${i}` }))
    expect(ok(list)).toBe(false)
  })

  it.each([
    ['a block id', { ...NOTE, id: '   ' }],
    ['a checklist label', { ...CHECKLIST, label: ' \t ' }],
    ['a checklist item text', { ...CHECKLIST, items: [{ id: 'i1', text: '  ', done: false }] }],
    ['a checklist item id', { ...CHECKLIST, items: [{ id: ' ', text: 'Passport', done: false }] }],
    ['a link label', { ...LINK, label: '\n ' }],
    ['a note text', { ...NOTE, text: '   ' }],
    // Unicode spaces (no-break, ideographic) are blank too.
    ['a checklist label (unicode spaces)', { ...CHECKLIST, label: ' 　' }],
    [
      'a checklist item text (unicode spaces)',
      { ...CHECKLIST, items: [{ id: 'i1', text: ' ', done: false }] },
    ],
    ['a link label (unicode spaces)', { ...LINK, label: '　 ' }],
  ])('rejects whitespace-only text in %s', (_field, block) => {
    expect(ok([block])).toBe(false)
  })

  it('rejects a non-array', () => {
    expect(ok(null)).toBe(false)
    expect(ok({})).toBe(false)
  })

  it('rejects a list whose serialized length exceeds MAX_DETAILS_CHARS', () => {
    // 20 valid blocks (each under its own cap) can only exceed the character cap via many large checklists.
    const big = (id: string): unknown => ({
      id,
      kind: 'checklist',
      label: 'L',
      items: Array.from({ length: 50 }, (_, i) => ({
        id: `i${i}`,
        text: 't'.repeat(500),
        done: false,
      })),
    })
    const list = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, i) => big(`c${i}`))
    expect(JSON.stringify(list).length).toBeGreaterThan(MAX_DETAILS_CHARS)
    expect(ok(list)).toBe(false)
  })
})

describe('MAX_DETAILS_CHARS', () => {
  it('fits a max-size realistic exercise plan with room to spare', () => {
    const items = Array.from({ length: 30 }, (_, i) => ({
      id: `item-${i}`,
      name: `Exercise number ${i} with a long name`,
      dose: { kind: 'sets', sets: 5, repsMin: 8, repsMax: 12, restSec: 90, weight: '25 lb' },
      cues: Array.from({ length: 6 }, (_c, c) => `Cue ${c}: keep the back flat and breathe out`),
      diagram: PUSH_UP_DIAGRAM,
    }))
    const plan = {
      routes: Array.from({ length: MAX_ROUTES }, (_, r) => ({
        id: `r${r}`,
        name: `Route ${r}`,
        items,
      })),
    }
    // Premise: this plan is within the plan schema's own caps; if not, shrink it.
    const parsed = sessionPlanSchema.safeParse(plan)
    const usable = parsed.success
      ? plan
      : { routes: [{ id: 'r0', name: 'R', items: items.slice(0, 12) }] }
    const list = [{ id: 'x', kind: 'exercise', plan: usable }, NOTE, CHECKLIST, LINK]
    expect(sessionPlanSchema.safeParse(usable).success).toBe(true)
    expect(JSON.stringify(list).length).toBeLessThanOrEqual(MAX_DETAILS_CHARS)
    expect(ok(list)).toBe(true)
  })

  it('is a positive integer at least 32 KiB', () => {
    expect(Number.isInteger(MAX_DETAILS_CHARS)).toBe(true)
    expect(MAX_DETAILS_CHARS).toBeGreaterThanOrEqual(32 * 1024)
  })
})

describe('parseStoredDetails', () => {
  it('returns a valid stored list unchanged without reporting', () => {
    vi.mocked(reportMessage).mockClear()
    expect(parseStoredDetails([NOTE, LINK], 'event')).toEqual([NOTE, LINK])
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('reads null or undefined (a row from before the column) as no blocks, silently', () => {
    vi.mocked(reportMessage).mockClear()
    expect(parseStoredDetails(null, 'event')).toEqual([])
    expect(parseStoredDetails(undefined, 'series')).toEqual([])
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('reports an invalid list, naming its source, and reads it as no blocks', () => {
    vi.mocked(reportMessage).mockClear()
    expect(parseStoredDetails([{ id: 'x', kind: 'video' }], 'series')).toEqual([])
    expect(reportMessage).toHaveBeenCalledWith('Invalid details on series; ignoring them')
  })

  it('keeps a stored plan whose only flaw is a diagram, dropping just that diagram', () => {
    vi.mocked(reportMessage).mockClear()
    const stored = [
      NOTE,
      { id: 'x1', kind: 'exercise', plan: planWithDiagram(BAD_DIAGRAM), shared: true },
    ]
    const blocks = parseStoredDetails(stored, 'event')
    const exercise = findExerciseBlock(blocks)
    expect(exercise?.plan.routes[0]!.items[0]!.name).toBe('Squat')
    expect(exercise?.plan.routes[0]!.items[0]).not.toHaveProperty('diagram')
    expect(blocks[0]).toEqual(NOTE)
    expect(reportMessage).toHaveBeenCalledTimes(1)
    expect(reportMessage).toHaveBeenCalledWith(
      'Dropped an invalid diagram from stored details on event at [1].plan.routes[0].items[0].diagram',
    )
  })

  it('keeps a stored plan when a diagram cap is tightened later (a diagram over today’s caps)', () => {
    vi.mocked(reportMessage).mockClear()
    const line = { kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10 }
    const tooManyShapes = { shapes: Array.from({ length: MAX_DIAGRAM_SHAPES + 1 }, () => line) }
    const label = { kind: 'label', x: 10, y: 10, text: 'Hip' }
    const tooManyLabels = { shapes: Array.from({ length: MAX_DIAGRAM_LABELS + 1 }, () => label) }
    // Each shape is fine on its own: only the cap rejects these diagrams.
    expect(exerciseDiagramSchema.safeParse({ shapes: [line, label] }).success).toBe(true)
    for (const diagram of [tooManyShapes, tooManyLabels]) {
      const blocks = parseStoredDetails(
        [{ id: 'x1', kind: 'exercise', plan: planWithDiagram(diagram), shared: false }],
        'series',
      )
      expect(findExerciseBlock(blocks)?.plan.routes[0]!.items[0]!.id).toBe('sq')
    }
    expect(reportMessage).toHaveBeenCalledTimes(2)
    expect(reportMessage).not.toHaveBeenCalledWith('Invalid details on series; ignoring them')
  })

  it('reports only the invalid list, not its diagrams, when something else is wrong too', () => {
    vi.mocked(reportMessage).mockClear()
    const stored = [
      { id: 'x1', kind: 'exercise', plan: planWithDiagram(BAD_DIAGRAM), shared: false },
      { id: 'n9', kind: 'video' },
    ]
    expect(parseStoredDetails(stored, 'event')).toEqual([])
    expect(reportMessage).toHaveBeenCalledTimes(1)
    expect(reportMessage).toHaveBeenCalledWith('Invalid details on event; ignoring them')
  })
})

describe('findExerciseBlock', () => {
  it('returns the exercise block, or null when there is none', () => {
    expect(findExerciseBlock([NOTE, EXERCISE, LINK] as never)).toEqual(EXERCISE)
    expect(findExerciseBlock([NOTE] as never)).toBeNull()
    expect(findExerciseBlock([])).toBeNull()
  })
})

describe('parseModelDetailBlocks', () => {
  it('drops an invalid diagram, reports its path, and keeps the otherwise valid list', () => {
    const onDrop = vi.fn()
    const raw = [NOTE, { id: 'x1', kind: 'exercise', plan: planWithDiagram(BAD_DIAGRAM) }]
    const r = parseModelDetailBlocks(raw, onDrop)
    expect(r.success).toBe(true)
    expect(onDrop).toHaveBeenCalledTimes(1)
    expect(onDrop.mock.calls[0]![0]).toMatch(/routes\[0\]\.items\[0\]\.diagram/)
    const exercise = r.success ? findExerciseBlock(r.data) : null
    expect(exercise?.plan.routes[0]!.items[0]).not.toHaveProperty('diagram')
  })

  it('keeps a valid diagram and does not call onDrop', () => {
    const onDrop = vi.fn()
    const r = parseModelDetailBlocks(
      [{ id: 'x1', kind: 'exercise', plan: planWithDiagram(PUSH_UP_DIAGRAM) }],
      onDrop,
    )
    expect(r.success).toBe(true)
    expect(onDrop).not.toHaveBeenCalled()
    expect(MAX_DIAGRAM_SHAPES).toBeGreaterThan(0)
  })

  it('still rejects a structurally invalid block', () => {
    expect(parseModelDetailBlocks([{ id: 'x', kind: 'mystery' }], vi.fn()).success).toBe(false)
    expect(parseModelDetailBlocks([{ ...LINK, url: 'javascript:alert(1)' }], vi.fn()).success).toBe(
      false,
    )
  })

  it('does not mutate its input', () => {
    const raw = [{ id: 'x1', kind: 'exercise', plan: planWithDiagram(BAD_DIAGRAM) }]
    const before = JSON.stringify(raw)
    parseModelDetailBlocks(raw, vi.fn())
    expect(JSON.stringify(raw)).toBe(before)
  })

  it('tolerates a non-array input by rejecting it', () => {
    expect(parseModelDetailBlocks('nope', vi.fn()).success).toBe(false)
  })
})
