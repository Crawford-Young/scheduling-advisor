import { describe, it, expect, vi } from 'vitest'
import {
  DIAGRAM_VIEW_BOX_SIZE,
  MAX_DIAGRAM_ALT_LENGTH,
  MAX_DIAGRAM_LABELS,
  MAX_DIAGRAM_SHAPES,
  MAX_LABEL_LENGTH,
  MAX_POLYLINE_POINTS,
  MIN_POLYLINE_POINTS,
  dropInvalidDiagrams,
  exerciseDiagramSchema,
} from '@/lib/schemas/exercise-diagram'
import { sessionPlanSchema } from '@/lib/schemas/session-plan'
import { SAMPLE_DIAGRAMS } from '@/lib/schemas/exercise-diagram.fixtures'

const line = { kind: 'line', x1: 0, y1: 0, x2: 100, y2: 100 } as const
const circle = { kind: 'circle', cx: 50, cy: 50, r: 10 } as const
const ellipse = { kind: 'ellipse', cx: 50, cy: 50, rx: 20, ry: 10 } as const
const rect = { kind: 'rect', x: 10, y: 10, width: 30, height: 20 } as const
const polyline = {
  kind: 'polyline',
  points: [
    [0, 0],
    [50, 50],
  ],
} as const
const arrow = { kind: 'arrow', x1: 50, y1: 80, x2: 50, y2: 20 } as const
const label = { kind: 'label', x: 5, y: 95, text: 'Hips up' } as const

function diagramOf(...shapes: readonly unknown[]): unknown {
  return { shapes }
}

function ok(value: unknown): boolean {
  return exerciseDiagramSchema.safeParse(value).success
}

function repeat<T>(n: number, make: (i: number) => T): T[] {
  return Array.from({ length: n }, (_, i) => make(i))
}

describe('exerciseDiagramSchema — shapes', () => {
  it.each([
    ['line', line],
    ['circle', circle],
    ['ellipse', ellipse],
    ['rect', rect],
    ['polyline', polyline],
    ['arrow', arrow],
    ['label', label],
  ])('accepts a %s', (_kind, shape) => {
    expect(ok(diagramOf(shape))).toBe(true)
  })

  it('accepts emphasis on a shape', () => {
    expect(ok(diagramOf({ ...line, emphasis: true }, { ...label, emphasis: false }))).toBe(true)
  })

  it('rejects a non-boolean emphasis', () => {
    expect(ok(diagramOf({ ...line, emphasis: 'yes' }))).toBe(false)
  })

  it('accepts an optional alt', () => {
    expect(ok({ alt: 'A figure hanging from a bar', shapes: [line] })).toBe(true)
  })

  it.each(['path', 'image', 'foreignObject', 'use', 'text'])(
    'rejects an unknown shape kind (%s)',
    (kind) => {
      expect(ok(diagramOf({ ...line, kind }))).toBe(false)
    },
  )

  it.each([
    ['style', 'fill:red'],
    ['color', '#f00'],
    ['id', 'x'],
    ['href', 'javascript:alert(1)'],
    ['onclick', 'alert(1)'],
    ['stroke', 'red'],
    ['class', 'evil'],
  ])('rejects an extra %s key on a shape', (key, value) => {
    expect(ok(diagramOf({ ...circle, [key]: value }))).toBe(false)
  })

  it('rejects an extra key on the diagram itself', () => {
    expect(ok({ shapes: [line], svg: '<svg/>' })).toBe(false)
  })

  it.each([-1, 101, Number.POSITIVE_INFINITY, Number.NaN])(
    'rejects an out-of-range coordinate (%s)',
    (x1) => {
      expect(ok(diagramOf({ ...line, x1 }))).toBe(false)
    },
  )

  it('accepts coordinates on the view-box edges', () => {
    expect(ok(diagramOf({ kind: 'line', x1: 0, y1: 0, x2: DIAGRAM_VIEW_BOX_SIZE, y2: 0 }))).toBe(
      true,
    )
  })

  it('rejects a coordinate given as a string', () => {
    expect(ok(diagramOf({ ...circle, cx: '50' }))).toBe(false)
  })

  it.each([0, -5, 101])('rejects a non-positive or oversized radius (%s)', (r) => {
    expect(ok(diagramOf({ ...circle, r }))).toBe(false)
  })

  it.each([
    ['rx', 0],
    ['ry', 101],
  ])('rejects an ellipse %s of %s', (key, value) => {
    expect(ok(diagramOf({ ...ellipse, [key]: value }))).toBe(false)
  })

  it.each([
    ['width', 0],
    ['height', 101],
  ])('rejects a rect %s of %s', (key, value) => {
    expect(ok(diagramOf({ ...rect, [key]: value }))).toBe(false)
  })

  it('accepts a size of exactly the view box', () => {
    expect(ok(diagramOf({ ...rect, x: 0, y: 0, width: 100, height: 100 }))).toBe(true)
  })

  it('rejects a polyline with too few points', () => {
    const points = repeat(MIN_POLYLINE_POINTS - 1, () => [1, 1])
    expect(ok(diagramOf({ kind: 'polyline', points }))).toBe(false)
  })

  it('accepts a polyline at the point cap and rejects one past it', () => {
    const at = repeat(MAX_POLYLINE_POINTS, (i) => [i, i])
    const past = repeat(MAX_POLYLINE_POINTS + 1, (i) => [i, i])
    expect(ok(diagramOf({ kind: 'polyline', points: at }))).toBe(true)
    expect(ok(diagramOf({ kind: 'polyline', points: past }))).toBe(false)
  })

  it.each([[[1, 2, 3]], [[1]], [[1, 200]]])('rejects a malformed point %j', (point) => {
    expect(ok(diagramOf({ kind: 'polyline', points: [[0, 0], point] }))).toBe(false)
  })

  it('rejects an empty label and accepts one at the length cap', () => {
    expect(ok(diagramOf({ ...label, text: '' }))).toBe(false)
    expect(ok(diagramOf({ ...label, text: 'x'.repeat(MAX_LABEL_LENGTH) }))).toBe(true)
    expect(ok(diagramOf({ ...label, text: 'x'.repeat(MAX_LABEL_LENGTH + 1) }))).toBe(false)
  })

  it('accepts up to the label cap and rejects one more', () => {
    const at = repeat(MAX_DIAGRAM_LABELS, () => label)
    expect(ok(diagramOf(...at))).toBe(true)
    expect(ok(diagramOf(...at, label))).toBe(false)
  })

  it('rejects an empty shape list', () => {
    expect(ok({ shapes: [] })).toBe(false)
  })

  it('accepts the shape cap and rejects one more shape', () => {
    expect(ok(diagramOf(...repeat(MAX_DIAGRAM_SHAPES, () => line)))).toBe(true)
    expect(ok(diagramOf(...repeat(MAX_DIAGRAM_SHAPES + 1, () => line)))).toBe(false)
  })

  it('rejects a whitespace-only alt or label, which would name nothing', () => {
    expect(ok({ alt: '   ', shapes: [line] })).toBe(false)
    expect(ok(diagramOf({ ...label, text: ' \t ' }))).toBe(false)
  })

  it('bounds alt between 1 character and the cap', () => {
    expect(ok({ alt: '', shapes: [line] })).toBe(false)
    expect(ok({ alt: 'x'.repeat(MAX_DIAGRAM_ALT_LENGTH), shapes: [line] })).toBe(true)
    expect(ok({ alt: 'x'.repeat(MAX_DIAGRAM_ALT_LENGTH + 1), shapes: [line] })).toBe(false)
  })

  it('rejects markup in place of a diagram', () => {
    expect(ok('<svg><script>alert(1)</script></svg>')).toBe(false)
  })

  it.each(Object.entries(SAMPLE_DIAGRAMS))('accepts the %s sample', (_name, diagram) => {
    expect(ok(diagram)).toBe(true)
  })
})

// ── Plans carrying diagrams ───────────────────────────────────────────────────

const setsDose = { kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 60 } as const
const validDiagram = { alt: 'A push-up', shapes: [line, arrow] }

function planWith(itemExtra: object, partExtra: object = {}): Record<string, unknown> {
  return {
    routes: [
      {
        id: 'r1',
        name: 'Main',
        items: [
          { id: 'i1', name: 'Push-up', dose: setsDose, cues: [], ...itemExtra },
          {
            id: 'i2',
            name: 'Finisher',
            dose: {
              kind: 'circuit',
              rounds: 2,
              parts: [{ id: 'p1', name: 'Squat', dose: setsDose, ...partExtra }],
            },
            cues: [],
          },
        ],
      },
    ],
  }
}

const INVALID_DIAGRAMS: readonly (readonly [string, unknown])[] = [
  ['an unknown shape kind', { shapes: [{ ...line, kind: 'path' }] }],
  ['an extra key', { shapes: [{ ...line, style: 'stroke:red' }] }],
  ['an out-of-range coordinate', { shapes: [{ ...line, x2: 150 }] }],
  ['too many shapes', { shapes: repeat(MAX_DIAGRAM_SHAPES + 1, () => line) }],
]

describe('sessionPlanSchema — diagrams', () => {
  it('parses a plan with a diagram on an item and on a circuit part', () => {
    const result = sessionPlanSchema.safeParse(
      planWith({ diagram: validDiagram }, { diagram: validDiagram }),
    )
    expect(result.success).toBe(true)
  })

  it('keeps the diagram on the parsed item', () => {
    const parsed = sessionPlanSchema.parse(planWith({ diagram: validDiagram }))
    expect(parsed.routes[0]!.items[0]!.diagram).toEqual(validDiagram)
  })

  it('still parses a plan with no diagrams', () => {
    expect(sessionPlanSchema.safeParse(planWith({})).success).toBe(true)
  })

  it.each(INVALID_DIAGRAMS)('rejects, not strips, an item diagram with %s', (_why, diagram) => {
    expect(sessionPlanSchema.safeParse(planWith({ diagram })).success).toBe(false)
  })

  it.each(INVALID_DIAGRAMS)('rejects a circuit part diagram with %s', (_why, diagram) => {
    expect(sessionPlanSchema.safeParse(planWith({}, { diagram })).success).toBe(false)
  })
})

// ── dropInvalidDiagrams ───────────────────────────────────────────────────────

describe('dropInvalidDiagrams', () => {
  it.each([null, undefined, 'plan', 5, [1, 2]])('returns a non-plan value as is (%j)', (value) => {
    expect(dropInvalidDiagrams(value)).toBe(value)
  })

  it('returns an object with no routes array as is', () => {
    const value = { routes: 'nope', other: 1 }
    expect(dropInvalidDiagrams(value)).toEqual(value)
  })

  it('keeps valid diagrams', () => {
    const plan = planWith({ diagram: validDiagram }, { diagram: validDiagram })
    expect(dropInvalidDiagrams(plan)).toEqual(plan)
  })

  it.each(INVALID_DIAGRAMS)('drops an item diagram with %s', (_why, diagram) => {
    expect(dropInvalidDiagrams(planWith({ diagram }))).toEqual(planWith({}))
  })

  it.each(INVALID_DIAGRAMS)('drops a circuit part diagram with %s', (_why, diagram) => {
    expect(dropInvalidDiagrams(planWith({}, { diagram }))).toEqual(planWith({}))
  })

  it('lets a plan whose only flaw was a diagram pass validation', () => {
    const raw = planWith({ diagram: INVALID_DIAGRAMS[0]![1] }, { diagram: 'markup' })
    expect(sessionPlanSchema.safeParse(raw).success).toBe(false)
    expect(sessionPlanSchema.safeParse(dropInvalidDiagrams(raw)).success).toBe(true)
  })

  it('reports each dropped diagram by its path', () => {
    const onDrop = vi.fn()
    dropInvalidDiagrams(planWith({ diagram: 'bad' }, { diagram: { shapes: [] } }), onDrop)
    expect(onDrop.mock.calls).toEqual([
      ['routes[0].items[0].diagram'],
      ['routes[0].items[1].dose.parts[0].diagram'],
    ])
  })

  it('never mutates its input', () => {
    const raw = planWith({ diagram: 'bad' }, { diagram: 'bad' })
    const snapshot = structuredClone(raw)
    dropInvalidDiagrams(raw)
    expect(raw).toEqual(snapshot)
  })

  it('touches nothing but invalid diagrams, even in an otherwise invalid plan', () => {
    const raw = {
      extra: 'kept',
      routes: [
        'not a route',
        { id: 'r0', items: 'not a list' },
        {
          id: 'r1',
          unknown: true,
          items: [
            null,
            { id: 'i1', dose: 'not a dose', cues: 'bad', diagram: { shapes: [] }, extra: 1 },
            { id: 'i2', dose: { kind: 'sets', parts: [{ diagram: 'kept, not a circuit' }] } },
            { id: 'i3', dose: { kind: 'circuit', parts: 'not a list' } },
            { id: 'i4', dose: { kind: 'circuit', parts: [7, { id: 'p', diagram: 'x', bad: 1 }] } },
            { id: 'i5', diagram: undefined },
          ],
        },
      ],
    }
    expect(dropInvalidDiagrams(raw)).toEqual({
      extra: 'kept',
      routes: [
        'not a route',
        { id: 'r0', items: 'not a list' },
        {
          id: 'r1',
          unknown: true,
          items: [
            null,
            { id: 'i1', dose: 'not a dose', cues: 'bad', extra: 1 },
            { id: 'i2', dose: { kind: 'sets', parts: [{ diagram: 'kept, not a circuit' }] } },
            { id: 'i3', dose: { kind: 'circuit', parts: 'not a list' } },
            { id: 'i4', dose: { kind: 'circuit', parts: [7, { id: 'p', bad: 1 }] } },
            { id: 'i5', diagram: undefined },
          ],
        },
      ],
    })
  })
})
