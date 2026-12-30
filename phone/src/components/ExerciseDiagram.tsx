import type { ReactElement } from 'react'
import { View } from 'react-native'
import { Dumbbell } from 'lucide-react-native'
import Svg, { Circle, Ellipse, Line, Polygon, Polyline, Rect, Text } from 'react-native-svg'
import type { ArrowShape, Diagram, DiagramShape } from '@/pure/types'
import { fonts } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

/** Shapes are placed on a square of this many units. */
const VIEW_BOX_SIZE = 100
/** In points on the screen, so a thumbnail stays as clear as the large picture. */
const STROKE_WIDTH = 2
const EMPHASIS_STROKE_WIDTH = 3
/** Text in a smaller picture could not be read. */
const MIN_SIZE_FOR_LABELS = 120
const LABEL_FONT_SIZE = 7
/** The arrow's head, in units: its tip goes this far past the end of the line. */
const ARROW_TIP = 1.6
const ARROW_LENGTH = 8
const ARROW_HALF_WIDTH = 4
const ROUNDING = 100
const PLACEHOLDER_ICON_PART = 0.4

/** Every number a shape is drawn from; none for a kind this version doesn't know. */
function numbersOf(shape: DiagramShape): readonly number[] {
  switch (shape.kind) {
    case 'line':
    case 'arrow':
      return [shape.x1, shape.y1, shape.x2, shape.y2]
    case 'circle':
      return [shape.cx, shape.cy, shape.r]
    case 'ellipse':
      return [shape.cx, shape.cy, shape.rx, shape.ry]
    case 'rect':
      return [shape.x, shape.y, shape.width, shape.height]
    case 'polyline':
      return shape.points.flat()
    case 'label':
      return [shape.x, shape.y]
    default:
      return []
  }
}

function isInside(value: unknown): boolean {
  return typeof value === 'number' && value >= 0 && value <= VIEW_BOX_SIZE
}

function canDraw({ shapes }: Diagram): boolean {
  return (
    shapes.length > 0 &&
    shapes.every((shape) => {
      const numbers = numbersOf(shape)
      return numbers.length > 0 && numbers.every(isInside)
    })
  )
}

function arrowHead({ x1, y1, x2, y2 }: ArrowShape): string {
  const angle = Math.atan2(y2 - y1, x2 - x1)
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)]
  const corner = (along: number, across: number): string =>
    [x2 + along * cos - across * sin, y2 + along * sin + across * cos]
      .map((value) => Math.round(value * ROUNDING) / ROUNDING)
      .join(',')
  const base = ARROW_TIP - ARROW_LENGTH
  return [
    corner(ARROW_TIP, 0),
    corner(base, ARROW_HALF_WIDTH),
    corner(base, -ARROW_HALF_WIDTH),
  ].join(' ')
}

interface ShapeViewProps {
  readonly shape: DiagramShape
  readonly color: string
  readonly strokeWidth: number
}

/** Each field is named here: nothing else a plan holds reaches the drawing. */
function ShapeView({ shape, color, strokeWidth }: ShapeViewProps): ReactElement {
  const paint = {
    stroke: color,
    strokeWidth,
    fill: 'none',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  } as const
  switch (shape.kind) {
    case 'line':
      return <Line x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} {...paint} />
    case 'arrow':
      return (
        <>
          <Line x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} {...paint} />
          <Polygon points={arrowHead(shape)} fill={color} />
        </>
      )
    case 'circle':
      return <Circle cx={shape.cx} cy={shape.cy} r={shape.r} {...paint} />
    case 'ellipse':
      return <Ellipse cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} {...paint} />
    case 'rect':
      return <Rect x={shape.x} y={shape.y} width={shape.width} height={shape.height} {...paint} />
    case 'polyline':
      return <Polyline points={shape.points.map((p) => p.join(',')).join(' ')} {...paint} />
    case 'label':
      return (
        <Text
          x={shape.x}
          y={shape.y}
          fontSize={LABEL_FONT_SIZE}
          fontFamily={fonts.sans}
          fill={color}
        >
          {shape.text}
        </Text>
      )
  }
}

export interface ExerciseDiagramProps {
  readonly diagram: Diagram | null
  /** The side of the square, in points. */
  readonly size: number
}

/**
 * An exercise's drawing, built shape by shape from checked numbers: a plan can hold text a model
 * wrote, so none of it is ever read as markup. It adds nothing to the words beside it, so the
 * screen reader skips it. Without a drawing that can be read it is a plain picture.
 */
export function ExerciseDiagram({ diagram, size }: ExerciseDiagramProps): ReactElement {
  const { color } = useTheme()
  const square = { width: size, height: size }

  if (diagram === null || !canDraw(diagram)) {
    return (
      <View
        testID="exercise-diagram-placeholder"
        aria-hidden
        className="items-center justify-center rounded-md bg-surface-raised"
        style={square}
      >
        <Dumbbell size={size * PLACEHOLDER_ICON_PART} color={color('muted-foreground')} />
      </View>
    )
  }

  const unitsPerPoint = VIEW_BOX_SIZE / size
  return (
    <View testID="exercise-diagram" aria-hidden style={square}>
      <Svg width={size} height={size} viewBox={`0 0 ${VIEW_BOX_SIZE} ${VIEW_BOX_SIZE}`}>
        {diagram.shapes
          .filter((shape) => shape.kind !== 'label' || size >= MIN_SIZE_FOR_LABELS)
          .map((shape, index) => (
            <ShapeView
              key={index}
              shape={shape}
              color={color(shape.emphasis ? 'accent-subtle-foreground' : 'muted-foreground')}
              strokeWidth={(shape.emphasis ? EMPHASIS_STROKE_WIDTH : STROKE_WIDTH) * unitsPerPoint}
            />
          ))}
      </Svg>
    </View>
  )
}
