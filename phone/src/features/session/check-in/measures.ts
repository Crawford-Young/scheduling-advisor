import type { Dose } from '@/pure/types'

/** What an exercise's numbers count: "reps", "seconds", "rounds out of 6". */
export function measureOf(dose: Dose): string {
  switch (dose.kind) {
    case 'sets':
      return 'reps'
    case 'hold':
      return 'seconds'
    case 'duration':
      return 'minutes'
    case 'intervals':
    case 'circuit':
      return `rounds out of ${dose.rounds}`
  }
}

export interface BoxRow {
  /** Null when the exercise isn't done side by side. */
  readonly side: 'Left' | 'Right' | null
  /** The places of its values in the draft. */
  readonly indexes: readonly number[]
}

/** The draft holds left and right in turn; on screen each side has its own row. */
export function boxRows(dose: Dose, count: number): readonly BoxRow[] {
  const all = Array.from({ length: count }, (_, index) => index)
  const hasSides = (dose.kind === 'sets' || dose.kind === 'hold') && dose.perSide === true
  if (!hasSides) return [{ side: null, indexes: all }]
  return [
    { side: 'Left', indexes: all.filter((index) => index % 2 === 0) },
    { side: 'Right', indexes: all.filter((index) => index % 2 === 1) },
  ]
}
