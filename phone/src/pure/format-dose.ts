// The dose wording of the web's session page (src/lib/session-plan-format.ts), kept the same
// text on both.

import type { Dose } from './types'

const SECONDS_PER_MINUTE = 60
// Rests and interval segments read as seconds ("rest 90 s") until they reach
// this length, then as minutes ("rest 3 min").
const SHORT_SPAN_MAX_SEC = 120

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

/** `30` → "30 s", `120` → "2 min", `90` → "1 min 30 s". */
export function formatSeconds(seconds: number): string {
  if (seconds < SECONDS_PER_MINUTE) return `${seconds} s`
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE)
  const rest = seconds % SECONDS_PER_MINUTE
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`
}

/** Rest and interval spans: "90 s" below 2 min, then `formatSeconds` ("3 min"). */
export function formatSpan(seconds: number): string {
  return seconds < SHORT_SPAN_MAX_SEC ? `${seconds} s` : formatSeconds(seconds)
}

function eachSide(perSide: boolean | undefined): string {
  return perSide === true ? ' each side' : ''
}

function restClause(restSec: number | undefined): string {
  return restSec !== undefined && restSec > 0 ? `, rest ${formatSpan(restSec)}` : ''
}

/**
 * One dose in plain English, e.g. "3 sets of 5 to 8, rest 90 s" or
 * "8 rounds: 30 s hard, 90 s easy". A circuit renders only its rounds and
 * between-round rest — the UI lists its parts separately.
 */
export function formatDose(dose: Dose): string {
  switch (dose.kind) {
    case 'sets': {
      const reps =
        dose.repsMin === dose.repsMax ? `${dose.repsMin}` : `${dose.repsMin} to ${dose.repsMax}`
      const weight = dose.weight !== undefined ? ` at ${dose.weight}` : ''
      return `${plural(dose.sets, 'set')} of ${reps}${eachSide(dose.perSide)}${weight}${restClause(dose.restSec)}`
    }
    case 'hold':
      return `${plural(dose.holds, 'hold')} of ${formatSeconds(dose.holdSec)}${eachSide(dose.perSide)}${restClause(dose.restSec)}`
    case 'duration': {
      const time = formatSeconds(Math.round(dose.minutes * SECONDS_PER_MINUTE))
      const effort = dose.effort !== undefined ? ` at ${dose.effort}` : ''
      return `${time}${eachSide(dose.perSide)}${effort}`
    }
    case 'intervals': {
      const work = `${formatSpan(dose.workSec)} ${dose.workEffort ?? 'work'}`
      const rest =
        dose.restSec > 0 ? `, ${formatSpan(dose.restSec)} ${dose.restEffort ?? 'rest'}` : ''
      return `${plural(dose.rounds, 'round')}${eachSide(dose.perSide)}: ${work}${rest}`
    }
    case 'circuit':
      return `${plural(dose.rounds, 'round')}${eachSide(dose.perSide)}${restClause(dose.restSec)}`
  }
}

/** "1 item" / "6 items". */
export function formatItemCount(count: number): string {
  return plural(count, 'item')
}
