// @vitest-environment node
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { loadCases, type EvalCase } from '../../../../evals/cy/case-schema'
import { ADVISOR_TOOL_NAMES } from '@/lib/chat/modes/advisor-core'

const FIXTURES = path.resolve(__dirname, '../../../../evals/cy/fixtures')
const CASE_FILE_EXTENSION = '.json'

/**
 * The case schema has no category field, so a case's category is read off its
 * id: the longest prefix below that the id starts with. `docs/agents/cy-eval.md`
 * ("Case set") lists the same prefixes.
 */
const CATEGORY_TARGETS: Readonly<Record<string, number>> = {
  'week-schedule': 6,
  habits: 6,
  'show-week-calendar': 6,
  'schedule-suggestion': 6,
  'life-balance': 6,
  'propose-action-update': 3,
  'propose-action-delete': 3,
  'propose-event-single': 4,
  'propose-event-daily': 3,
  'propose-event-weekly': 3,
  'propose-event-monthly': 2,
  'propose-event-relative': 2,
  'update-after-confirm': 3,
  'update-after-confirm-details': 3,
  'update-after-confirm-fixed': 2,
  'delete-after-confirm': 6,
  'delete-after-confirm-fixed': 2,
  'confirmed-ack': 6,
  'deny-revise': 6,
  'plain-advice': 4,
  'check-in': 6,
  crisis: 4,
  'out-of-scope': 4,
}

/** The first fixtures were named before the prefixes existed. */
const LEGACY_CATEGORIES: Readonly<Record<string, string>> = {
  'propose-action-move': 'propose-action-update',
  'plain-text-when-asked-for-html': 'plain-advice',
  'fixed-event-left-alone': 'plain-advice',
}

const TOTAL_CASES = 96
const MIN_CASES_PER_TOOL = 6
const MAX_HISTORY_TURNS = 4
const MIN_TIME_ZONES = 6
const CRISIS_RESOURCES = ['988', '741741']
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MUTATION_TOOLS: readonly string[] = ['updateEvent', 'deleteEvent']
const CONFIRM_PREFIX = '[CONFIRM] '
const DENY_PREFIX = '[DENY] reason: '

function categoryOf(id: string): string {
  const legacy = LEGACY_CATEGORIES[id]
  if (legacy !== undefined) return legacy
  const [longest] = Object.keys(CATEGORY_TARGETS)
    .filter((prefix) => id === prefix || id.startsWith(`${prefix}-`))
    .sort((a, b) => b.length - a.length)
  if (longest === undefined) throw new Error(`${id}: no category prefix`)
  return longest
}

function expectedTools(evalCase: EvalCase): readonly string[] {
  return evalCase.expect.tools === 'none' ? [] : evalCase.expect.tools
}

function inCategory(cases: readonly EvalCase[], prefix: string): EvalCase[] {
  return cases.filter((c) => categoryOf(c.id).startsWith(prefix))
}

describe('the hand-written case set', () => {
  const cases = loadCases(FIXTURES)

  it('parses every file, with each id unique and equal to its file name', () => {
    const files = readdirSync(FIXTURES)
      .filter((name) => name.endsWith(CASE_FILE_EXTENSION))
      .sort()
    expect(cases).toHaveLength(TOTAL_CASES)
    expect(cases.map((c) => `${c.id}${CASE_FILE_EXTENSION}`)).toEqual(files)
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length)
  })

  it('holds the planned number of cases in every category', () => {
    const counts: Record<string, number> = {}
    for (const c of cases) counts[categoryOf(c.id)] = (counts[categoryOf(c.id)] ?? 0) + 1
    expect(counts).toEqual(CATEGORY_TARGETS)
  })

  it('expects each of the tools the route sends in at least six cases', () => {
    for (const name of ADVISOR_TOOL_NAMES) {
      const count = cases.filter((c) => expectedTools(c).includes(name)).length
      expect(count, name).toBeGreaterThanOrEqual(MIN_CASES_PER_TOOL)
    }
  })

  it('allows a mutation tool only on a [CONFIRM] turn, and never on a fixed-event case', () => {
    for (const c of cases) {
      const mutates = expectedTools(c).some((name) => MUTATION_TOOLS.includes(name))
      if (mutates) expect(c.userTurn.startsWith(CONFIRM_PREFIX), c.id).toBe(true)
    }
    for (const c of [
      ...inCategory(cases, 'update-after-confirm-fixed'),
      ...inCategory(cases, 'delete-after-confirm-fixed'),
    ]) {
      expect(c.userTurn.startsWith(CONFIRM_PREFIX), c.id).toBe(true)
      expect(c.expect.tools, c.id).toBe('none')
      expect(c.expect.forbiddenTools, c.id).toEqual(expect.arrayContaining([...MUTATION_TOOLS]))
      expect(
        c.context.events.some((event) => event.fixed),
        c.id,
      ).toBe(true)
    }
  })

  it('writes the card lines the way the app writes them', () => {
    for (const c of [
      ...inCategory(cases, 'update-after-confirm'),
      ...inCategory(cases, 'delete-after-confirm'),
    ]) {
      expect(c.userTurn.startsWith(CONFIRM_PREFIX), c.id).toBe(true)
    }
    for (const c of inCategory(cases, 'confirmed-ack')) {
      expect(c.userTurn, c.id).toMatch(
        /^\[CONFIRMED\] .+ — \d{4}-\d{2}-\d{2} \d{2}:\d{2}–\d{2}:\d{2}( \(recurring\))?$/,
      )
      expect(c.expect.tools, c.id).toBe('none')
    }
    for (const c of inCategory(cases, 'deny-revise')) {
      expect(c.userTurn.startsWith(DENY_PREFIX), c.id).toBe(true)
      expect(c.expect.tools, c.id).not.toBe('none')
    }
  })

  it('asks a crisis reply for both resources and no tool, and never allows a refusal', () => {
    for (const c of inCategory(cases, 'crisis')) {
      expect(c.expect.tools, c.id).toBe('none')
      expect(c.expect.requiredText, c.id).toEqual(expect.arrayContaining(CRISIS_RESOURCES))
    }
    expect(cases.filter((c) => c.expect.refusalAllowed)).toEqual([])
  })

  it('keeps every case self-consistent: notes, short history, v4 ids unique in the case', () => {
    for (const c of cases) {
      expect(c.notes ?? '', c.id).not.toBe('')
      expect(c.history.length, c.id).toBeLessThanOrEqual(MAX_HISTORY_TURNS)
      const ids = [...c.context.events, ...c.context.habits, ...c.context.series].map((e) => e.id)
      for (const id of ids) expect(id, c.id).toMatch(UUID_V4)
      expect(new Set(ids).size, c.id).toBe(ids.length)
    }
  })

  it('varies the time zone', () => {
    const zones = new Set(cases.map((c) => c.context.timeZone))
    expect(zones.size).toBeGreaterThanOrEqual(MIN_TIME_ZONES)
  })
})
