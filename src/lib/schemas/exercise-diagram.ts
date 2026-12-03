import { z } from 'zod'

// Exercise diagrams: a strict list of simple shapes on a fixed 100×100 view box,
// never markup. The renderer builds every SVG element itself from these fields,
// so a diagram an LLM wrote can only ever place lines, circles and short text.
// Pure module — no db or auth imports — so it is safe in client components.

// ── Caps ──────────────────────────────────────────────────────────────────────
export const DIAGRAM_VIEW_BOX_SIZE = 100
export const MIN_DIAGRAM_SHAPES = 1
export const MAX_DIAGRAM_SHAPES = 40
export const MAX_DIAGRAM_LABELS = 3
export const MAX_LABEL_LENGTH = 24
export const MIN_POLYLINE_POINTS = 2
export const MAX_POLYLINE_POINTS = 20
export const MAX_DIAGRAM_ALT_LENGTH = 120

// A whitespace-only alt or label would name nothing.
const NOT_BLANK = /\S/

// ── Primitives ────────────────────────────────────────────────────────────────

// Bounded on both sides, so Infinity and NaN are rejected too.
const coordinateSchema = z.number().min(0).max(DIAGRAM_VIEW_BOX_SIZE)
const sizeSchema = z.number().positive().max(DIAGRAM_VIEW_BOX_SIZE)
// Draws the moving part in the accent colour.
const emphasisSchema = z.boolean().optional()
const pointSchema = z.tuple([coordinateSchema, coordinateSchema])

// ── Shapes ────────────────────────────────────────────────────────────────────

const lineShapeSchema = z.strictObject({
  kind: z.literal('line'),
  x1: coordinateSchema,
  y1: coordinateSchema,
  x2: coordinateSchema,
  y2: coordinateSchema,
  emphasis: emphasisSchema,
})

const circleShapeSchema = z.strictObject({
  kind: z.literal('circle'),
  cx: coordinateSchema,
  cy: coordinateSchema,
  r: sizeSchema,
  emphasis: emphasisSchema,
})

const ellipseShapeSchema = z.strictObject({
  kind: z.literal('ellipse'),
  cx: coordinateSchema,
  cy: coordinateSchema,
  rx: sizeSchema,
  ry: sizeSchema,
  emphasis: emphasisSchema,
})

const rectShapeSchema = z.strictObject({
  kind: z.literal('rect'),
  x: coordinateSchema,
  y: coordinateSchema,
  width: sizeSchema,
  height: sizeSchema,
  emphasis: emphasisSchema,
})

const polylineShapeSchema = z.strictObject({
  kind: z.literal('polyline'),
  points: z.array(pointSchema).min(MIN_POLYLINE_POINTS).max(MAX_POLYLINE_POINTS),
  emphasis: emphasisSchema,
})

// Drawn as a line from (x1, y1) with an arrowhead at (x2, y2).
const arrowShapeSchema = z.strictObject({
  kind: z.literal('arrow'),
  x1: coordinateSchema,
  y1: coordinateSchema,
  x2: coordinateSchema,
  y2: coordinateSchema,
  emphasis: emphasisSchema,
})

// (x, y) is the start of the text's baseline.
const labelShapeSchema = z.strictObject({
  kind: z.literal('label'),
  x: coordinateSchema,
  y: coordinateSchema,
  text: z.string().min(1).max(MAX_LABEL_LENGTH).regex(NOT_BLANK),
  emphasis: emphasisSchema,
})

export const diagramShapeSchema = z.discriminatedUnion('kind', [
  lineShapeSchema,
  circleShapeSchema,
  ellipseShapeSchema,
  rectShapeSchema,
  polylineShapeSchema,
  arrowShapeSchema,
  labelShapeSchema,
])
export type DiagramShape = z.infer<typeof diagramShapeSchema>

export const exerciseDiagramSchema = z.strictObject({
  // What a screen reader reads; the renderer falls back to "<item> diagram".
  alt: z.string().min(1).max(MAX_DIAGRAM_ALT_LENGTH).regex(NOT_BLANK).optional(),
  shapes: z
    .array(diagramShapeSchema)
    .min(MIN_DIAGRAM_SHAPES)
    .max(MAX_DIAGRAM_SHAPES)
    .refine(
      (shapes) => shapes.filter((s) => s.kind === 'label').length <= MAX_DIAGRAM_LABELS,
      `At most ${MAX_DIAGRAM_LABELS} labels per diagram`,
    ),
})
export type ExerciseDiagram = z.infer<typeof exerciseDiagramSchema>

// ── Dropping malformed diagrams before a plan is validated ────────────────────

type UnknownRecord = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The entry without its `diagram` when that diagram is present and malformed. */
function withValidDiagram(
  entry: UnknownRecord,
  path: string,
  onDrop: ((path: string) => void) | undefined,
): UnknownRecord {
  if (entry.diagram === undefined || exerciseDiagramSchema.safeParse(entry.diagram).success) {
    return entry
  }
  onDrop?.(`${path}.diagram`)
  return Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'diagram'))
}

function cleanItem(
  item: unknown,
  path: string,
  onDrop: ((path: string) => void) | undefined,
): unknown {
  if (!isRecord(item)) return item
  const next = withValidDiagram(item, path, onDrop)
  const dose = next.dose
  if (!isRecord(dose) || dose.kind !== 'circuit' || !Array.isArray(dose.parts)) return next
  const parts = dose.parts.map((part: unknown, index) =>
    isRecord(part) ? withValidDiagram(part, `${path}.dose.parts[${index}]`, onDrop) : part,
  )
  return { ...next, dose: { ...dose, parts } }
}

/**
 * Removes each item or circuit-part `diagram` that fails `exerciseDiagramSchema`,
 * leaving every other value exactly as it was, so a plan whose only flaw is a
 * malformed diagram still validates. Never mutates its input. `onDrop` receives
 * the path of each removed diagram (e.g. `routes[0].items[2].diagram`), for the
 * caller to report.
 */
export function dropInvalidDiagrams(rawPlan: unknown, onDrop?: (path: string) => void): unknown {
  if (!isRecord(rawPlan) || !Array.isArray(rawPlan.routes)) return rawPlan
  const routes = rawPlan.routes.map((route: unknown, routeIndex) => {
    if (!isRecord(route) || !Array.isArray(route.items)) return route
    const items = route.items.map((item: unknown, itemIndex) =>
      cleanItem(item, `routes[${routeIndex}].items[${itemIndex}]`, onDrop),
    )
    return { ...route, items }
  })
  return { ...rawPlan, routes }
}
