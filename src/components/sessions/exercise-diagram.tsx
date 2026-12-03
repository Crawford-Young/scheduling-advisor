import * as React from 'react'
import { useId } from 'react'
import { cn } from '@/lib/utils'
import {
  DIAGRAM_VIEW_BOX_SIZE,
  type DiagramShape,
  type ExerciseDiagram,
} from '@/lib/schemas/exercise-diagram'

// Screen pixels, not view-box units (non-scaling stroke), so a 40 px thumbnail
// stays as legible as the 160 px view.
const STROKE_WIDTH = 2
const EMPHASIS_STROKE_WIDTH = 3
const LABEL_FONT_SIZE = 7
// Arrowhead size in view-box units, so it scales with the diagram.
const ARROW_HEAD_SIZE = 8
const ARROW_PATH_SIZE = 10
const ARROW_REF_X = 8
const ARROW_REF_Y = ARROW_PATH_SIZE / 2
const ARROW_PATH = `M0,0 L${ARROW_PATH_SIZE},${ARROW_REF_Y} L0,${ARROW_PATH_SIZE} z`
const VIEW_BOX = `0 0 ${DIAGRAM_VIEW_BOX_SIZE} ${DIAGRAM_VIEW_BOX_SIZE}`

// The moving part. accent-subtle-foreground keeps 3:1 against the surface in
// both themes, where the plain accent is too light on white.
const EMPHASIS_CLASS = 'text-accent-subtle-foreground'

export type DiagramSize = 'part' | 'thumbnail' | 'large'

const SIZE_CLASS: Readonly<Record<DiagramSize, string>> = {
  part: 'size-10',
  thumbnail: 'size-16',
  // About 160 px, narrower when the column is.
  large: 'aspect-square h-auto w-full max-w-40',
}

interface ExerciseDiagramViewProps {
  readonly diagram: ExerciseDiagram
  /** Names the picture when the diagram has no alt. */
  readonly itemName: string
  readonly size: DiagramSize
  /** A second copy of a picture already named nearby: hidden from assistive tech. */
  readonly decorative?: boolean
  readonly className?: string
}

/** Every SVG attribute the renderer sets; no shape field is ever spread. */
interface StrokeProps {
  readonly stroke: 'currentColor'
  readonly fill: 'none'
  readonly strokeWidth: number
  readonly strokeLinecap: 'round'
  readonly strokeLinejoin: 'round'
  readonly vectorEffect: 'non-scaling-stroke'
  readonly className: string | undefined
}

function strokeProps(emphasis: boolean | undefined): StrokeProps {
  return {
    stroke: 'currentColor',
    fill: 'none',
    strokeWidth: emphasis === true ? EMPHASIS_STROKE_WIDTH : STROKE_WIDTH,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    vectorEffect: 'non-scaling-stroke',
    className: emphasis === true ? EMPHASIS_CLASS : undefined,
  }
}

interface MarkerIds {
  readonly plain: string
  readonly emphasis: string
}

function renderShape(shape: DiagramShape, key: number, markers: MarkerIds): React.JSX.Element {
  const paint = strokeProps(shape.emphasis)
  switch (shape.kind) {
    case 'line':
      return <line key={key} x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} {...paint} />
    case 'circle':
      return <circle key={key} cx={shape.cx} cy={shape.cy} r={shape.r} {...paint} />
    case 'ellipse':
      return (
        <ellipse key={key} cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} {...paint} />
      )
    case 'rect':
      return (
        <rect
          key={key}
          x={shape.x}
          y={shape.y}
          width={shape.width}
          height={shape.height}
          {...paint}
        />
      )
    case 'polyline':
      return (
        <polyline
          key={key}
          points={shape.points.map(([x, y]) => `${x},${y}`).join(' ')}
          {...paint}
        />
      )
    case 'arrow': {
      const markerId = shape.emphasis === true ? markers.emphasis : markers.plain
      return (
        <line
          key={key}
          x1={shape.x1}
          y1={shape.y1}
          x2={shape.x2}
          y2={shape.y2}
          markerEnd={`url(#${markerId})`}
          {...paint}
        />
      )
    }
    case 'label':
      // The text is a React-escaped text node: markup in it stays text.
      return (
        <text
          key={key}
          x={shape.x}
          y={shape.y}
          fontSize={LABEL_FONT_SIZE}
          fill="currentColor"
          className={paint.className}
        >
          {shape.text}
        </text>
      )
  }
}

function ArrowMarker({
  id,
  className,
}: {
  readonly id: string
  readonly className?: string
}): React.JSX.Element {
  return (
    <marker
      id={id}
      className={className}
      viewBox={`0 0 ${ARROW_PATH_SIZE} ${ARROW_PATH_SIZE}`}
      refX={ARROW_REF_X}
      refY={ARROW_REF_Y}
      markerWidth={ARROW_HEAD_SIZE}
      markerHeight={ARROW_HEAD_SIZE}
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d={ARROW_PATH} fill="currentColor" />
    </marker>
  )
}

/**
 * Draws an exercise diagram from its validated shape list, building every SVG
 * element itself: no markup from the plan ever reaches the DOM. Strokes use
 * the current colour (muted), the emphasised moving part the accent.
 */
export function ExerciseDiagramView({
  diagram,
  itemName,
  size,
  decorative = false,
  className,
}: ExerciseDiagramViewProps): React.JSX.Element {
  // useId's colons (or guillemets) are not valid in a url(#…) reference.
  const baseId = `diagram-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`
  const markers: MarkerIds = { plain: `${baseId}-arrow`, emphasis: `${baseId}-arrow-emphasis` }
  const arrows = diagram.shapes.filter((shape) => shape.kind === 'arrow')
  const hasPlainArrow = arrows.some((shape) => shape.emphasis !== true)
  const hasEmphasisArrow = arrows.some((shape) => shape.emphasis === true)

  return (
    <svg
      viewBox={VIEW_BOX}
      {...(decorative
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': diagram.alt ?? `${itemName} diagram` })}
      focusable="false"
      className={cn('text-muted-foreground shrink-0', SIZE_CLASS[size], className)}
    >
      {arrows.length > 0 && (
        <defs>
          {hasPlainArrow && <ArrowMarker id={markers.plain} />}
          {hasEmphasisArrow && <ArrowMarker id={markers.emphasis} className={EMPHASIS_CLASS} />}
        </defs>
      )}
      {diagram.shapes
        // Text is unreadable below the large size, so small copies draw lines only.
        .filter((shape) => size === 'large' || shape.kind !== 'label')
        .map((shape, index) => renderShape(shape, index, markers))}
    </svg>
  )
}
