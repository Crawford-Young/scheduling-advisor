/**
 * The shapes the app shares with the Cybond API (`docs/api/api-v1.schema.json`). Plain
 * interfaces, so this folder needs no library. `src/api/contract.ts` reads answers into them.
 */

export interface SetsDose {
  readonly kind: 'sets'
  readonly sets: number
  readonly repsMin: number
  readonly repsMax: number
  readonly restSec: number
  readonly weight?: string | undefined
  readonly perSide?: boolean | undefined
}

export interface HoldDose {
  readonly kind: 'hold'
  readonly holds: number
  readonly holdSec: number
  readonly restSec?: number | undefined
  readonly perSide?: boolean | undefined
}

export interface DurationDose {
  readonly kind: 'duration'
  readonly minutes: number
  readonly effort?: string | undefined
  readonly perSide?: boolean | undefined
}

export interface IntervalsDose {
  readonly kind: 'intervals'
  readonly rounds: number
  readonly workSec: number
  readonly restSec: number
  readonly workEffort?: string | undefined
  readonly restEffort?: string | undefined
  readonly perSide?: boolean | undefined
}

export type SimpleDose = SetsDose | HoldDose | DurationDose | IntervalsDose

export interface CircuitPart {
  readonly id: string
  readonly name: string
  readonly dose: SimpleDose
  readonly cues?: readonly string[] | undefined
  readonly diagram?: Diagram | undefined
}

export interface CircuitDose {
  readonly kind: 'circuit'
  readonly rounds: number
  readonly parts: readonly CircuitPart[]
  readonly restSec?: number | undefined
  readonly perSide?: boolean | undefined
}

export type Dose = SimpleDose | CircuitDose

interface Emphasis {
  readonly emphasis?: boolean | undefined
}

interface Segment extends Emphasis {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
}

export interface LineShape extends Segment {
  readonly kind: 'line'
}

export interface ArrowShape extends Segment {
  readonly kind: 'arrow'
}

export interface CircleShape extends Emphasis {
  readonly kind: 'circle'
  readonly cx: number
  readonly cy: number
  readonly r: number
}

export interface EllipseShape extends Emphasis {
  readonly kind: 'ellipse'
  readonly cx: number
  readonly cy: number
  readonly rx: number
  readonly ry: number
}

export interface RectShape extends Emphasis {
  readonly kind: 'rect'
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface PolylineShape extends Emphasis {
  readonly kind: 'polyline'
  readonly points: readonly (readonly [number, number])[]
}

export interface LabelShape extends Emphasis {
  readonly kind: 'label'
  readonly x: number
  readonly y: number
  readonly text: string
}

export type DiagramShape =
  LineShape | ArrowShape | CircleShape | EllipseShape | RectShape | PolylineShape | LabelShape

/** Drawn on a 100 by 100 view box. */
export interface Diagram {
  readonly alt?: string | undefined
  readonly shapes: readonly DiagramShape[]
}

export interface PlanItem {
  readonly id: string
  readonly name: string
  readonly dose: Dose
  readonly cues: readonly string[]
  readonly variant?: string | undefined
  readonly diagram?: Diagram | undefined
}

export interface PlanRoute {
  readonly id: string
  readonly name: string
  readonly items: readonly PlanItem[]
}

export interface Plan {
  readonly routes: readonly PlanRoute[]
}

export type ItemStatus = 'done' | 'partial' | 'skipped'

export interface SetsActual {
  readonly kind: 'sets'
  readonly reps: readonly number[]
  readonly weight?: string | undefined
}

export interface HoldActual {
  readonly kind: 'hold'
  readonly holdSec: readonly number[]
  readonly weight?: string | undefined
}

export interface DurationActual {
  readonly kind: 'duration'
  readonly minutes: number
}

export interface IntervalsActual {
  readonly kind: 'intervals'
  readonly rounds: number
}

export type SimpleActual = SetsActual | HoldActual | DurationActual | IntervalsActual

export interface CircuitPartActual {
  readonly partId: string
  readonly actual: SimpleActual
}

export interface CircuitActual {
  readonly kind: 'circuit'
  readonly rounds: number
  readonly parts?: readonly CircuitPartActual[] | undefined
}

export type ItemActual = SimpleActual | CircuitActual

export interface ItemResult {
  readonly itemId: string
  readonly status: ItemStatus
  readonly actual?: ItemActual | undefined
  readonly note?: string | undefined
}

export type Answer = 'did' | 'didnt'

export interface DayCheckIn {
  readonly kind: 'day'
  readonly answer: Answer
  readonly note: string | null
  readonly checkedInAt: string
}

export interface SessionCheckIn {
  readonly kind: 'session'
  readonly answer: Answer
  readonly routeId: string
  readonly results: readonly ItemResult[]
  readonly checkedInAt: string
}

export type CheckIn = DayCheckIn | SessionCheckIn

interface EventFields {
  readonly id: string
  readonly title: string
  readonly endAt: string | null
  readonly allDay: boolean
  readonly status: 'pending' | 'completed'
  readonly fixed: boolean
  /** A session of a habit. */
  readonly tracked: boolean
  readonly seriesId: string | null
  readonly location: string | null
  readonly hasPlan: boolean
  readonly checkIn: CheckIn | null
  /** Its own colour, by name. Null when it has none. */
  readonly color: string | null
  /** The colour of the calendar it was imported from, as `#rrggbb`. Drawn first when set. */
  readonly colorHex: string | null
}

export interface ScheduleEvent extends EventFields {
  readonly startAt: string
  /** YYYY-MM-DD in the zone of the answer. */
  readonly localDate: string
}

export interface EventDetail extends EventFields {
  readonly startAt: string | null
  readonly description: string | null
  readonly plan: Plan | null
}

export interface Schedule {
  readonly timeZone: string
  readonly from: string
  readonly to: string
  readonly events: readonly ScheduleEvent[]
  readonly truncated: boolean
}

export interface Habit {
  /** The id of its series. */
  readonly id: string
  readonly title: string
  readonly pattern: string
  readonly weeklyTarget: number | null
  readonly completedThisWeek: number
  readonly nextStartAt: string | null
}

export interface Habits {
  readonly timeZone: string
  /** A Sunday. */
  readonly weekStart: string
  /** A Saturday. */
  readonly weekEnd: string
  readonly habits: readonly Habit[]
}

export interface Profile {
  /** Tells accounts apart, nothing else. The API doesn't send it yet. */
  readonly id?: string | undefined
  readonly name: string | null
  readonly timeZone: string
  readonly massUnit: 'kg' | 'lb'
  readonly distanceUnit: 'km' | 'mi'
  readonly use24h: boolean
}
