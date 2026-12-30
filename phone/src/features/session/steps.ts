// What the card says about each step of an exercise's timer. A step is an index into
// `timerSegments`, which puts the lead-in first.

import { buildTimerSegments, GET_READY_SEGMENT, type TimerSegment } from '@/pure/session-timer'
import type { CircuitDose, Dose, SetsDose } from '@/pure/types'

const LEAD_IN_STEPS = 1

export type TimedDose = Exclude<Dose, SetsDose>

/**
 * The timer of an exercise, or null for sets: a person does the reps at their own speed and says
 * when a set is done.
 */
export function timerSegments(dose: Dose): readonly TimerSegment[] | null {
  const segments = dose.kind === 'sets' ? null : buildTimerSegments(dose)
  return segments === null ? null : [GET_READY_SEGMENT, ...segments]
}

/** The rest after a set, or null when the plan has none. */
export function restSegments(dose: SetsDose): readonly TimerSegment[] | null {
  return dose.restSec === 0 ? null : [{ label: 'Rest', seconds: dose.restSec, kind: 'rest' }]
}

interface Counted {
  readonly count: number
  /** The word on the card. */
  readonly noun: string
  /** The word in the timer's own labels. */
  readonly labelNoun: string
}

function countedOf(dose: Dose): Counted {
  switch (dose.kind) {
    case 'sets':
      return { count: dose.sets, noun: 'set', labelNoun: 'set' }
    case 'hold':
      return { count: dose.holds, noun: 'set', labelNoun: 'hold' }
    case 'duration':
      return { count: 1, noun: '', labelNoun: '' }
    case 'intervals':
    case 'circuit':
      return { count: dose.rounds, noun: 'round', labelNoun: 'round' }
  }
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** "Set 2 of 3", or "Next: set 2 of 3" while resting before it; null when there is only one. */
function countLine({ count, noun }: Counted, number: number, coming: boolean): string | null {
  if (count === 1) return null
  const text = `${noun} ${number} of ${count}`
  return coming ? `Next: ${text}` : capitalized(text)
}

/** The count line of an exercise counted in sets. */
export function setCountText(dose: SetsDose, setsDone: number, resting: boolean): string | null {
  return countLine(countedOf(dose), setsDone + 1, resting)
}

interface RoundPlace {
  /** Counted from 1; the coming round during the rest before it. */
  readonly round: number
  /** The step's place within its round. */
  readonly offset: number
  readonly between: boolean
}

function placeOf(dose: Dose, step: number): RoundPlace {
  const { count } = countedOf(dose)
  const steps = (timerSegments(dose)?.length ?? 0) - LEAD_IN_STEPS
  // Every round has the same steps, and there is one step between two rounds or none. So the
  // steps divide evenly by the rounds only when there is none.
  const gap = steps % count === 0 ? 0 : 1
  const stride = (steps + gap) / count
  const index = Math.max(0, step - LEAD_IN_STEPS)
  const offset = index % stride
  const between = gap === 1 && offset === stride - 1
  const round = Math.floor(index / stride) + 1
  return { round: between ? round + 1 : round, offset, between }
}

export function countText(dose: Dose, step: number): string | null {
  const { round, between } = placeOf(dose, step)
  return countLine(countedOf(dose), round, between)
}

/** The timer's own label without the count, which the card shows beside the name. */
export function stepLabel(dose: Dose, step: number): string {
  const label = timerSegments(dose)?.[step]?.label ?? ''
  const { count, labelNoun } = countedOf(dose)
  const counter = `${labelNoun} ${placeOf(dose, step).round} of ${count}`
  if (label.toLowerCase() === counter) return capitalized(labelNoun)
  return label.endsWith(`, ${counter}`) ? label.slice(0, -`, ${counter}`.length) : label
}

/** How many steps one part takes in one pass over the parts. */
function partSteps(dose: CircuitDose, part: CircuitDose['parts'][number]): number {
  const steps = buildTimerSegments({ ...dose, rounds: 1, parts: [part] })?.length ?? 0
  // Done once on each side: two equal passes around "Switch sides".
  return dose.perSide === true ? (steps - 1) / 2 : steps
}

/** The part of a circuit under way, or the coming one during a lead-in, a rest or a switch. */
export function currentPartId(dose: Dose, step: number): string | null {
  if (dose.kind !== 'circuit') return null
  const segments = timerSegments(dose) ?? []
  const working = segments.findIndex(({ kind }, index) => index >= step && kind === 'work')
  let offset = placeOf(dose, working).offset
  const lengths = dose.parts.map((part) => partSteps(dose, part))
  const pass = lengths.reduce((sum, length) => sum + length, 0)
  if (offset > pass) offset -= pass + 1
  const index = lengths.findIndex((length) => {
    offset -= length
    return offset < 0
  })
  return dose.parts[index]?.id ?? null
}

/** What the button that ends the step early says. */
export function nextStepText(dose: Dose, step: number): string {
  const segments = timerSegments(dose) ?? []
  if (segments[step]?.kind !== 'work') return 'Skip'
  if (segments[step + 1]?.kind === 'switch') return 'Side done'
  if (dose.kind === 'circuit') return 'Next'
  const { count, noun } = countedOf(dose)
  return count === 1 ? 'Done' : `${capitalized(noun)} done`
}
