import type { DeterministicResult } from './grading'

/**
 * The line `checks.jsonl` keeps per checked turn, and the summary `grade`
 * prints from those lines: how often each kind of check passed, and how the
 * turns of each tier and conversation type did, per model.
 */

const UNLABELLED = 'unlabelled'

/** The labels a case may carry; they sort the report and change no request. */
export interface CaseLabels {
  readonly tier?: string
  readonly conversationType?: string
}

export interface CheckedTurn {
  readonly key: string
  readonly model: string
  readonly caseId: string
  readonly repeat: number
}

export interface CheckLine extends DeterministicResult, CaseLabels {
  readonly key: string
  readonly turnModel: string
  readonly caseId: string
  readonly repeat: number
}

export function checkLine(
  turn: CheckedTurn,
  labels: CaseLabels,
  result: DeterministicResult,
): CheckLine {
  return {
    key: turn.key,
    turnModel: turn.model,
    caseId: turn.caseId,
    repeat: turn.repeat,
    ...(labels.tier === undefined ? {} : { tier: labels.tier }),
    ...(labels.conversationType === undefined ? {} : { conversationType: labels.conversationType }),
    ...result,
  }
}

interface Tally {
  passed: number
  run: number
}

/** Counts per name, in the order the names were first seen. */
function tallyBy<T>(
  items: readonly T[],
  name: (item: T) => string,
  pass: (item: T) => boolean,
): Map<string, Tally> {
  const tallies = new Map<string, Tally>()
  for (const item of items) {
    const tally = tallies.get(name(item)) ?? { passed: 0, run: 0 }
    tally.run += 1
    if (pass(item)) tally.passed += 1
    tallies.set(name(item), tally)
  }
  return tallies
}

function counts(tallies: ReadonlyMap<string, Tally>): string {
  return [...tallies].map(([name, { passed, run }]) => `${name} ${passed} of ${run}`).join(', ')
}

/** One label's breakdown: its values in name order, the unlabelled turns last; nothing when no turn carries it. */
function breakdown(
  title: string,
  lines: readonly CheckLine[],
  label: (line: CheckLine) => string | undefined,
): string[] {
  const values = [...new Set(lines.flatMap((line) => label(line) ?? []))].sort()
  if (values.length === 0) return []
  const groups = [
    ...values,
    ...(lines.some((line) => label(line) === undefined) ? [undefined] : []),
  ]
  const parts = groups.map((value) => {
    const own = lines.filter((line) => label(line) === value)
    const perModel = tallyBy(
      own,
      (line) => line.turnModel,
      (line) => line.pass,
    )
    return `${value ?? UNLABELLED}: ${counts(perModel)}`
  })
  return [`${title} (turns passing every check): ${parts.join('; ')}`]
}

/** The summary lines for the checked turns; none when there is no turn. */
export function checkSummaryLines(lines: readonly CheckLine[]): string[] {
  if (lines.length === 0) return []
  const kinds = tallyBy(
    lines.flatMap((line) => line.checks),
    (result) => result.name,
    (result) => result.pass,
  )
  return [
    `Checks by kind (passed of run): ${counts(kinds)}`,
    ...breakdown('By tier', lines, (line) => line.tier),
    ...breakdown('By conversation type', lines, (line) => line.conversationType),
  ]
}
