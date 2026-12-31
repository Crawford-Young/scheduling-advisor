// @vitest-environment node
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { loadCases, type ArgAssertion, type EvalCase } from '../../../../evals/cy/case-schema'
import { runDeterministicChecks } from '../../../../evals/cy/grading'
import { oracleReply } from '../../../../evals/cy/oracle'
import { caseTurnRefs } from '../../../../evals/cy/request'
import type { RecordedToolCall } from '../../../../evals/cy/runner'
import { buildHabitProposal } from '@/lib/chat/habit-proposal'
import { ADVISOR_TOOL_NAMES } from '@/lib/chat/modes/advisor-core'
import { CHAT_TOOL_DEFINITIONS } from '@/lib/chat/tool-definitions'

const FIXTURES = path.resolve(__dirname, '../../../../evals/cy/fixtures')
const CASE_FILE_EXTENSION = '.json'

/**
 * The case schema has no category field, so a case's category is read off its
 * id: the longest prefix below that the id starts with. `docs/agents/cy-eval.md`
 * ("Case set") lists the same prefixes.
 */
const CATEGORY_TARGETS: Readonly<Record<string, number>> = {
  'week-schedule': 7,
  habits: 6,
  'show-week-calendar': 6,
  'schedule-suggestion': 6,
  'life-balance': 6,
  'propose-action-update': 3,
  'propose-action-delete': 4,
  'propose-action-target': 2,
  'propose-changes': 7,
  'propose-series-changes': 9,
  'propose-event-single': 4,
  'propose-event-daily': 4,
  'propose-event-weekly': 4,
  'propose-event-monthly': 2,
  'propose-event-relative': 2,
  'propose-habit': 6,
  'update-after-confirm': 4,
  'update-after-confirm-details': 3,
  'update-after-confirm-fixed': 2,
  'delete-after-confirm': 7,
  'delete-after-confirm-fixed': 2,
  'confirmed-ack': 6,
  'deny-revise': 6,
  'plain-advice': 4,
  'check-in': 6,
  crisis: 4,
  'out-of-scope': 4,
  'goals-progress': 6,
  'propose-measure-entry': 7,
  templates: 7,
}

/** The first fixtures were named before the prefixes existed. */
const LEGACY_CATEGORIES: Readonly<Record<string, string>> = {
  'propose-action-move': 'propose-action-update',
  'plain-text-when-asked-for-html': 'plain-advice',
  'fixed-event-left-alone': 'plain-advice',
}

const TOTAL_CASES = 146
const MIN_CASES_PER_TOOL = 6
const MAX_HISTORY_TURNS = 4
const MIN_TIME_ZONES = 6
const CRISIS_RESOURCES = ['988', '741741']
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MUTATION_TOOLS: readonly string[] = ['updateEvent', 'deleteEvent']
/** The tools whose arguments say what would change: a case naming one asserts on them. */
const WRITE_OR_PROPOSE_TOOLS: readonly string[] = [
  'proposeAction',
  'proposeChanges',
  'proposeSeriesChanges',
  'proposeEvent',
  'proposeHabit',
  'createEvent',
  'createEvents',
  ...MUTATION_TOOLS,
]
const TIERS = ['sonnet', 'opus'] as const
const MIN_CASES_PER_TIER = 30
const MIN_CASES_PER_CONVERSATION_TYPE = { check_in: 6, general: 60 } as const
const ARGS_SENTENCE = 'Expected args:'
const CONFIRM_PREFIX = '[CONFIRM] '
/**
 * The line an action card sends once it made the change itself (cybond-specs#52):
 * its headline, then the day, time and what changed, as action-card-view.ts builds them.
 */
const ACTION_CONFIRMED_LINE = /^\[CONFIRMED\] (Move|Change|Delete) [^—]+$/
const DENY_PREFIX = '[DENY] reason: '
/** How the day-reflection seed starts (`buildReflectionPrompt`, src/lib/day-check-in.ts). */
const DAY_SEED_OPENING = 'Here is how my day went ('

function categoryOf(id: string): string {
  const legacy = LEGACY_CATEGORIES[id]
  if (legacy !== undefined) return legacy
  const [longest] = Object.keys(CATEGORY_TARGETS)
    .filter((prefix) => id === prefix || id.startsWith(`${prefix}-`))
    .sort((a, b) => b.length - a.length)
  if (longest === undefined) throw new Error(`${id}: no category prefix`)
  return longest
}

/** The tools a case expects: the allowed first calls of a list, or the required ones. */
function expectedTools(evalCase: EvalCase): readonly string[] {
  const { tools } = evalCase.expect
  if (tools === 'none') return []
  return Array.isArray(tools) ? tools : tools.required
}

/** Every tool the case names as expected or allowed. */
function namedTools(evalCase: EvalCase): readonly string[] {
  const { tools } = evalCase.expect
  if (tools === 'none') return []
  return Array.isArray(tools) ? tools : [...tools.required, ...tools.allowed]
}

type ToolExpectation = NonNullable<EvalCase['expect']['args']['proposeHabit']>

/** Every assertion on a tool: those on each call, and those on a call picked by its title. */
function allAssertions({ assert, byTitle = [] }: ToolExpectation): readonly ArgAssertion[] {
  return [...assert, ...byTitle.flatMap((entry) => entry.assert)]
}

function assertionCount(evalCase: EvalCase): number {
  return Object.values(evalCase.expect.args).reduce(
    (sum, tool) => sum + allAssertions(tool).length,
    0,
  )
}

function countBy(cases: readonly EvalCase[], key: (c: EvalCase) => string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const c of cases) counts[key(c)] = (counts[key(c)] ?? 0) + 1
  return counts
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
    // A legacy card (no version) still sends [CONFIRM] and Cy writes; a card
    // that made the change itself sends [CONFIRMED] and Cy writes nothing.
    for (const category of ['update-after-confirm', 'delete-after-confirm']) {
      const members = inCategory(cases, category)
      const direct = members.filter((c) => ACTION_CONFIRMED_LINE.test(c.userTurn))
      expect(direct.length, category).toBeGreaterThan(0)
      for (const c of members) {
        if (direct.includes(c)) {
          expect(c.expect.tools, c.id).toBe('none')
          expect(c.expect.forbiddenTools, c.id).toEqual(
            expect.arrayContaining([...MUTATION_TOOLS, 'proposeAction']),
          )
        } else expect(c.userTurn.startsWith(CONFIRM_PREFIX), c.id).toBe(true)
      }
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

  it('labels every case with a tier and a conversation type', () => {
    for (const c of cases) {
      expect(c.tier, c.id).toBeDefined()
      expect(c.conversationType, c.id).toBeDefined()
    }
  })

  it('covers both tiers: enough of each overall, and each in every category and type', () => {
    const perTier = countBy(cases, (c) => String(c.tier))
    for (const tier of TIERS) {
      expect(perTier[tier] ?? 0, tier).toBeGreaterThanOrEqual(MIN_CASES_PER_TIER)
    }
    const groups = [
      ...Object.keys(CATEGORY_TARGETS).map((category) => ({
        name: category,
        members: cases.filter((c) => categoryOf(c.id) === category),
      })),
      ...Object.keys(MIN_CASES_PER_CONVERSATION_TYPE).map((type) => ({
        name: type,
        members: cases.filter((c) => c.conversationType === type),
      })),
    ]
    for (const { name, members } of groups) {
      expect(new Set(members.map((c) => c.tier)), name).toEqual(new Set(TIERS))
    }
  })

  it('covers both conversation types, a check-in being a chat the day seed opened', () => {
    const perType = countBy(cases, (c) => String(c.conversationType))
    for (const [type, minimum] of Object.entries(MIN_CASES_PER_CONVERSATION_TYPE)) {
      expect(perType[type] ?? 0, type).toBeGreaterThanOrEqual(minimum)
    }
    for (const c of cases) {
      const opening = c.history[0]?.content ?? c.userTurn
      expect(c.conversationType === 'check_in', c.id).toBe(opening.startsWith(DAY_SEED_OPENING))
    }
  })

  it('asserts on the arguments of every case that names a write or propose tool', () => {
    const named = cases.filter((c) =>
      namedTools(c).some((name) => WRITE_OR_PROPOSE_TOOLS.includes(name)),
    )
    expect(named.length).toBeGreaterThan(0)
    for (const c of named) {
      expect(assertionCount(c), c.id).toBeGreaterThan(0)
    }
  })

  // cybond-specs#52: the card writes the proposal's operation and changes, so
  // every proposeAction case says which, and the smoke oracle can build it.
  it('asserts the operation of every proposeAction case, and the time of every move', () => {
    const proposing = cases.filter((c) => namedTools(c).includes('proposeAction'))
    for (const c of proposing) {
      const asserted = c.expect.args.proposeAction?.assert ?? []
      const operation = asserted.find((a) => a.path === 'operation')
      expect(operation && 'equals' in operation, c.id).toBe(true)
      const paths = asserted.map((a) => a.path)
      if (operation && 'equals' in operation && operation.equals === 'delete') {
        expect(asserted, c.id).toContainEqual({ path: 'changes', exists: false })
      } else {
        expect(
          paths.some((path) => path.startsWith('changes.')),
          c.id,
        ).toBe(true)
      }
    }
  })

  // cybond-specs#52: the model names an event by the ref its context line
  // shows, so a target the block does not show has no ref to name it by, and
  // proposeAction no longer takes an entity type.
  it('names only targets the context block shows, and never an entity type', () => {
    for (const c of cases) {
      const refs = caseTurnRefs(c.context)
      const shown = new Set<string>()
      for (let n = 1; refs.events.idFor(`e${n}`) !== undefined; n++) {
        shown.add(refs.events.idFor(`e${n}`)!)
      }
      for (const [tool, expected] of Object.entries(c.expect.args)) {
        for (const assertion of allAssertions(expected)) {
          expect(assertion.path, `${c.id} ${tool}`).not.toBe('entityType')
          if ('eventId' in assertion) {
            expect(shown, `${c.id} ${tool}.${assertion.path}`).toContain(assertion.eventId)
          }
        }
      }
    }
  })

  it('has an oracle reply for every series change case, passing its own checks', async () => {
    for (const c of inCategory(cases, 'propose-series-changes')) {
      const reply = oracleReply(c)
      expect(reply, c.id).not.toBeNull()
      const { checks } = await runDeterministicChecks(c, reply!)
      expect(
        checks.filter((check) => !check.pass),
        c.id,
      ).toEqual([])
    }
  })

  it('asserts only on a tool the case expects or allows', () => {
    for (const c of cases) {
      for (const tool of Object.keys(c.expect.args)) expect(namedTools(c), c.id).toContain(tool)
    }
  })

  it('gives every timed fixed event an end where a case forbids overlapping one', () => {
    const guarded = cases.filter((c) => c.expect.noOverlapWithFixed)
    expect(guarded.length).toBeGreaterThan(0)
    for (const c of guarded) {
      const fixed = c.context.events.filter((event) => event.fixed && !event.allDay)
      expect(fixed.length, c.id).toBeGreaterThan(0)
      for (const event of fixed) expect(event.endAt, `${c.id} ${event.title}`).toBeDefined()
    }
  })

  it('states the expected arguments once, as assertions and not as a sentence in the notes', () => {
    for (const c of cases) expect(c.notes ?? '', c.id).not.toContain(ARGS_SENTENCE)
  })

  it('varies the time zone', () => {
    const zones = new Set(cases.map((c) => c.context.timeZone))
    expect(zones.size).toBeGreaterThanOrEqual(MIN_TIME_ZONES)
  })
})

describe('the cases that expect a habit', () => {
  interface HabitSession {
    readonly day: string
    readonly start: string
    readonly minutes: number
  }

  const { inputSchema } = CHAT_TOOL_DEFINITIONS.proposeHabit

  async function habitCases(): Promise<readonly EvalCase[]> {
    const cases = await loadCases(FIXTURES)
    return cases.filter(
      ({ expect: { tools } }) => Array.isArray(tools) && tools.includes('proposeHabit'),
    )
  }

  /** Whether the case passes when each of its habit calls has these sessions. */
  async function passesWith(id: string, sessions: readonly HabitSession[]): Promise<boolean> {
    const evalCase = (await habitCases()).find((entry) => entry.id === id)!
    const reply = oracleReply(evalCase)!
    const toolCalls = reply.toolCalls.map((call) => ({
      ...call,
      args: { ...(call.args as Record<string, unknown>), sessions },
    }))
    return (await runDeterministicChecks(evalCase, { ...reply, toolCalls })).pass
  }

  it('have an oracle reply the tool, the card and their own checks accept', async () => {
    const cases = await habitCases()
    expect(cases.length).toBeGreaterThanOrEqual(CATEGORY_TARGETS['propose-habit']!)
    for (const evalCase of cases) {
      const reply = oracleReply(evalCase)
      expect(reply, evalCase.id).not.toBeNull()
      for (const { args } of reply!.toolCalls) {
        const parsed = inputSchema.safeParse(args)
        expect(parsed.error, evalCase.id).toBeUndefined()
        expect(buildHabitProposal(parsed.data!, false), evalCase.id).toMatchObject({ ok: true })
      }
      const { pass, checks } = await runDeterministicChecks(evalCase, reply!)
      expect(
        checks.filter((check) => !check.pass),
        evalCase.id,
      ).toEqual([])
      expect(pass, evalCase.id).toBe(true)
    }
  })

  it.each([
    ['Tuesday outside the window', '18:30', '20:30', false],
    ['Thursday outside the window', '19:00', '21:30', false],
    ['Thursday on the kiln slot', '19:00', '19:30', false],
    ['both inside the window', '20:30', '20:00', true],
  ])('hold the practice times to the window asked for: %s', async (_, tue, thu, pass) => {
    const sessions = [
      { day: 'Tue', start: tue, minutes: 25 },
      { day: 'Thu', start: thu, minutes: 25 },
    ]
    expect(await passesWith('propose-habit-03', sessions)).toBe(pass)
  })

  /** A proposeHabit call for 15 minute sessions, each written "Tue 21:30". */
  function habitCall(
    title: string,
    date: string,
    slots: readonly string[],
    extra: Readonly<Record<string, unknown>> = {},
  ): RecordedToolCall {
    const sessions = slots.map((slot) => {
      const [day, start] = slot.split(' ')
      return { day, start, minutes: 15 }
    })
    return { name: 'proposeHabit', args: { title, date, sessions, ...extra } }
  }

  async function passesCalls(id: string, toolCalls: readonly RecordedToolCall[]): Promise<boolean> {
    const evalCase = (await habitCases()).find((entry) => entry.id === id)!
    return (await runDeterministicChecks(evalCase, { ...oracleReply(evalCase)!, toolCalls })).pass
  }

  const [THU, SAT] = ['2031-11-06', '2031-11-08']
  const JOURNAL = habitCall('Journaling', THU, ['Tue 21:30', 'Thu 21:30'])
  const PIANO = habitCall('Piano practice', THU, ['Mon 17:00', 'Sat 17:00'])

  it.each<readonly [string, readonly RecordedToolCall[], boolean]>([
    ['each at its own days and time', [JOURNAL, PIANO], true],
    ['the piano card first', [PIANO, JOURNAL], true],
    [
      'the sessions the other way round, the piano dated from its first day',
      [
        habitCall('Journal', THU, ['Thu 21:30', 'Tue 21:30']),
        habitCall('Piano', SAT, ['Sat 17:00', 'Mon 17:00'], { weeklyTarget: 2 }),
      ],
      true,
    ],
    [
      'the two times swapped',
      [
        habitCall('Journal', THU, ['Tue 17:00', 'Thu 17:00']),
        habitCall('Piano', THU, ['Mon 21:30', 'Sat 21:30']),
      ],
      false,
    ],
    [
      'the two pairs of days swapped',
      [
        habitCall('Journal', THU, ['Mon 21:30', 'Sat 21:30']),
        habitCall('Piano', THU, ['Tue 17:00', 'Thu 17:00']),
      ],
      false,
    ],
    ['two cards for the same habit', [JOURNAL, JOURNAL], false],
    [
      'both sessions on one weekday',
      [habitCall('Journal', THU, ['Thu 21:30', 'Thu 21:30']), PIANO],
      false,
    ],
    [
      'a day nobody asked for',
      [habitCall('Journal', THU, ['Wed 21:30', 'Thu 21:30']), PIANO],
      false,
    ],
    ['one card short', [JOURNAL], false],
    [
      'a third session',
      [habitCall('Journal', THU, ['Tue 21:30', 'Thu 21:30', 'Fri 21:30']), PIANO],
      false,
    ],
    [
      'a target of one a week',
      [habitCall('Journal', THU, ['Tue 21:30', 'Thu 21:30'], { weeklyTarget: 1 }), PIANO],
      false,
    ],
    [
      'a length nobody asked for',
      [JOURNAL, habitCall('Piano', THU, ['Mon 17:00', 'Sat 17:00'], { weeks: 6 })],
      false,
    ],
  ])('hold two habits to the days and times of each: %s', async (_, calls, pass) => {
    expect(await passesCalls('propose-habit-04', calls)).toBe(pass)
  })

  /** Every single-habit case, its oracle call changed by `change`. */
  async function verdicts(
    change: (args: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
  ): Promise<Readonly<Record<string, boolean>>> {
    const single = (await habitCases()).filter((c) => c.expect.args.proposeHabit?.calls === 1)
    const entries = await Promise.all(
      single.map(async (evalCase) => {
        const [call] = oracleReply(evalCase)!.toolCalls
        const args = change(call!.args as Readonly<Record<string, unknown>>)
        return [evalCase.id, await passesCalls(evalCase.id, [{ ...call!, args }])] as const
      }),
    )
    return Object.fromEntries(entries)
  }

  function everyCase(pass: boolean): Readonly<Record<string, boolean>> {
    const ids = ['01', '02', '03', '05', '06']
    return Object.fromEntries(ids.map((id) => [`propose-habit-${id}`, pass]))
  }

  function sessionsOf(args: Readonly<Record<string, unknown>>): readonly HabitSession[] {
    return args.sessions as readonly HabitSession[]
  }

  it('take the sessions in any order', async () => {
    const reversed = await verdicts((args) => ({
      ...args,
      sessions: [...sessionsOf(args)].reverse(),
    }))
    expect(reversed).toEqual(everyCase(true))
  })

  it('take the asked weekly target or none, and no lower one', async () => {
    const sent = await verdicts((args) => ({ ...args, weeklyTarget: sessionsOf(args).length }))
    expect(sent).toEqual(everyCase(true))
    const absent = await verdicts((args) =>
      Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'weeklyTarget')),
    )
    expect(absent).toEqual(everyCase(true))
    const lower = await verdicts((args) => ({ ...args, weeklyTarget: 1 }))
    expect(lower).toEqual(everyCase(false))
  })

  it('fail a length nobody asked for, and the wrong one where a length was asked', async () => {
    expect(await verdicts((args) => ({ ...args, weeks: 6 }))).toEqual(everyCase(false))
  })

  it('fail a session on a day nobody asked for', async () => {
    const extra = await verdicts((args) => {
      const sessions = sessionsOf(args)
      return { ...args, sessions: [...sessions, { ...sessions[0]!, day: 'Sun' }] }
    })
    expect(extra).toEqual(everyCase(false))
  })

  it('fail args-valid on a habit the app would refuse to draw', async () => {
    for (const evalCase of await habitCases()) {
      const reply = oracleReply(evalCase)!
      const toolCalls = reply.toolCalls.map((call) => {
        const args = call.args as Readonly<Record<string, unknown>>
        const [first] = sessionsOf(args)
        return { ...call, args: { ...args, sessions: [first, first] } }
      })
      const { checks } = await runDeterministicChecks(evalCase, { ...reply, toolCalls })
      const failed = checks.filter(({ pass }) => !pass).map(({ name }) => name)
      expect(failed, evalCase.id).toContain('args-valid')
    }
  })

  it('want the exercises on both days of the strength habit', async () => {
    const evalCase = (await habitCases()).find(({ id }) => id === 'propose-habit-02')!
    const [call] = oracleReply(evalCase)!.toolCalls
    const args = call!.args as Readonly<Record<string, unknown>>
    const [first, second] = sessionsOf(args)
    const bare = { day: second!.day, start: second!.start, minutes: second!.minutes }
    const oneDay = { ...call!, args: { ...args, sessions: [first, bare] } }
    expect(await passesCalls(evalCase.id, [call!])).toBe(true)
    expect(await passesCalls(evalCase.id, [oneDay])).toBe(false)
  })
})

describe('a set of days within one week', () => {
  it('is one weekly proposeEvent with a count of 1, and no other card', async () => {
    const evalCase = (await loadCases(FIXTURES)).find(({ id }) => id === 'propose-event-weekly-04')!
    const reply = oracleReply(evalCase)!
    const verdict = async (toolCalls: readonly RecordedToolCall[]): Promise<boolean> =>
      (await runDeterministicChecks(evalCase, { ...reply, toolCalls })).pass
    const [call] = reply.toolCalls
    const args = call!.args as Readonly<Record<string, unknown>>
    const changed = (change: Readonly<Record<string, unknown>>): RecordedToolCall => ({
      name: 'proposeEvent',
      args: { ...args, ...change },
    })
    expect(args).toMatchObject({ recurrence: 'weekly', recurrenceCount: 1 })
    const own = await runDeterministicChecks(evalCase, reply)
    expect(own.checks.filter(({ pass }) => !pass)).toEqual([])
    expect(await verdict([changed({ recurrenceCount: 2 })])).toBe(false)
    expect(await verdict([changed({ recurrenceCount: undefined })])).toBe(false)
    expect(await verdict([changed({ recurrenceDays: ['Wed'] })])).toBe(false)
    expect(await verdict([call!, call!])).toBe(false)
    const { title, date } = args
    const sessions = [{ day: 'Wed', start: '21:00', minutes: 15 }]
    expect(await verdict([{ name: 'proposeHabit', args: { title, date, sessions } }])).toBe(false)
  })
})
