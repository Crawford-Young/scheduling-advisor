import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn(), reportError: vi.fn() }))

import { reportMessage } from '@/lib/report-error'
import {
  buildHabitProposal,
  habitProposalSummaryForModel,
  parseHabitProposal,
  type HabitProposal,
} from '@/lib/chat/habit-proposal'
import { detailBlocksSchema, type DetailBlock } from '@/lib/schemas/detail-blocks'
import { SQUAT_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'

const SETS = { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 60 } as const
const HOLD = { kind: 'hold', holds: 3, holdSec: 30 } as const

const SQUAT = { id: 'sq', name: 'Goblet squat', dose: SETS, cues: ['Heels down'] }
const PUSH_UP = { id: 'pu', name: 'Incline push-up', dose: SETS }
const PLANK = { id: 'pl', name: 'Side plank', dose: HOLD, variant: 'Knees down' }
const NOTE = { id: 'n', kind: 'note', text: 'Bring water' }
const BAD_DIAGRAM = { alt: 'A squiggle', shapes: [{ kind: 'spiral', x: 1, y: 1 }] }

// 2026-01-05 is a Monday.
const STRENGTH = {
  title: 'Strength basics',
  date: '2026-01-05',
  sessions: [
    { day: 'Mon', start: '18:00', minutes: 30, exercises: ['sq', 'pu'] },
    { day: 'Wed', start: '18:30', minutes: 45, exercises: ['pl', 'sq'] },
  ],
  exercises: [SQUAT, PUSH_UP, PLANK],
}

type Built = ReturnType<typeof buildHabitProposal>

/** The model's arguments are loose, so the cases send plain objects. */
function build(input: Record<string, unknown>, sharedDefault = false): Built {
  return buildHabitProposal(
    input as unknown as Parameters<typeof buildHabitProposal>[0],
    sharedDefault,
  )
}

function proposalOf(input: Record<string, unknown>, sharedDefault = false): HabitProposal {
  const built = build(input, sharedDefault)
  if (!built.ok) throw new Error(`refused: ${built.error}`)
  return built.proposal
}

function errorOf(input: Record<string, unknown>): string {
  const built = build(input)
  if (built.ok) throw new Error('expected a refusal')
  return built.error
}

function blocksOf(proposal: HabitProposal, index: number): readonly DetailBlock[] {
  return proposal.sessions[index]?.details ?? []
}

function itemsOf(proposal: HabitProposal, index: number) {
  const block = blocksOf(proposal, index).find((candidate) => candidate.kind === 'exercise')
  if (block?.kind !== 'exercise') throw new Error('no exercise block')
  expect(block.plan.routes).toHaveLength(1)
  return block.plan.routes[0]!.items
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('buildHabitProposal: assembly', () => {
  it('gives each session one plan of the exercises it names, in the order it names them', () => {
    const proposal = proposalOf(STRENGTH)
    expect(itemsOf(proposal, 0).map(({ name }) => name)).toEqual([
      'Goblet squat',
      'Incline push-up',
    ])
    expect(itemsOf(proposal, 1).map(({ name }) => name)).toEqual(['Side plank', 'Goblet squat'])
  })

  it('carries the dose, cues and variant, and fills missing cues with none', () => {
    const proposal = proposalOf(STRENGTH)
    expect(itemsOf(proposal, 0)[0]).toMatchObject({ dose: SETS, cues: ['Heels down'] })
    expect(itemsOf(proposal, 0)[1]).toMatchObject({ dose: SETS, cues: [] })
    expect(itemsOf(proposal, 1)[0]).toMatchObject({ dose: HOLD, variant: 'Knees down', cues: [] })
  })

  it('adds the common blocks to every session, after its plan', () => {
    const proposal = proposalOf({ ...STRENGTH, details: [NOTE] })
    for (const index of [0, 1]) {
      const blocks = blocksOf(proposal, index)
      expect(blocks.map(({ kind }) => kind)).toEqual(['exercise', 'note'])
      expect(blocks[1]).toMatchObject({ kind: 'note', text: 'Bring water' })
    }
  })

  it('makes block lists a series can store, with ids unique in each session', () => {
    const proposal = proposalOf({
      ...STRENGTH,
      details: [NOTE, { ...NOTE, text: 'Same id, other words' }],
    })
    for (const index of [0, 1]) {
      const blocks = blocksOf(proposal, index)
      expect(detailBlocksSchema.safeParse(blocks).success).toBe(true)
      expect(new Set(blocks.map(({ id }) => id)).size).toBe(3)
    }
  })

  it.each([true, false])('gives every block the share default (%s)', (sharedDefault) => {
    const proposal = proposalOf({ ...STRENGTH, details: [NOTE] }, sharedDefault)
    const flags = proposal.sessions.flatMap(({ details }) => (details ?? []).map((b) => b.shared))
    expect(flags).toEqual([sharedDefault, sharedDefault, sharedDefault, sharedDefault])
  })

  it('says the sharing was asked for when a block is flagged against the setting', () => {
    const flagged = { ...STRENGTH, details: [{ ...NOTE, shared: true }] }
    expect(proposalOf(flagged, false).sharingAsked).toBe(true)
    expect(parseHabitProposal(proposalOf(flagged, false))).toHaveProperty('sharingAsked', true)
  })

  it.each([
    ['the setting shares every block', { shared: true }, true],
    ['the setting shares and no block is flagged', {}, true],
    ['no block is flagged', {}, false],
    ['a block is flagged as not shared', { shared: false }, false],
  ])('leaves `sharingAsked` out when %s', (_when, flag, sharedDefault) => {
    const proposal = proposalOf({ ...STRENGTH, details: [{ ...NOTE, ...flag }] }, sharedDefault)
    expect(proposal).not.toHaveProperty('sharingAsked')
  })

  it('leaves `details` out of a session with no blocks', () => {
    const proposal = proposalOf({
      title: 'Evening reading',
      date: '2026-01-05',
      sessions: [{ day: 'Mon', start: '21:00', minutes: 20 }],
    })
    expect(proposal.sessions[0]).toEqual({
      day: 'Mon',
      date: '2026-01-05',
      start: '21:00',
      end: '21:20',
      minutes: 20,
    })
    expect(proposal.sessions[0]).not.toHaveProperty('details')
  })

  it('keeps the title, description, weeks and session titles, and the end across an hour', () => {
    const proposal = proposalOf({
      title: 'Evening reading',
      description: 'A chapter a night',
      date: '2026-01-05',
      weeks: 8,
      sessions: [{ day: 'Mon', start: '09:50', minutes: 85, title: 'Long read' }],
    })
    expect(proposal).toMatchObject({
      title: 'Evening reading',
      description: 'A chapter a night',
      date: '2026-01-05',
      weeks: 8,
    })
    expect(proposal.sessions[0]).toMatchObject({ title: 'Long read', start: '09:50', end: '11:15' })
  })

  it('counts the sessions as the weekly target unless one is given, and leaves weeks out when open-ended', () => {
    expect(proposalOf(STRENGTH).weeklyTarget).toBe(2)
    expect(proposalOf({ ...STRENGTH, weeklyTarget: 1 }).weeklyTarget).toBe(1)
    expect(proposalOf(STRENGTH).weeks).toBeUndefined()
  })
})

describe('buildHabitProposal: first occurrences', () => {
  function datesFrom(
    date: string,
    days: readonly string[],
  ): readonly (readonly [string, string])[] {
    const proposal = proposalOf({
      title: 'Walk',
      date,
      sessions: days.map((day) => ({ day, start: '07:00', minutes: 20 })),
    })
    return proposal.sessions.map((session) => [session.day, session.date])
  }

  it('puts each session on its first day on or after the start, in that order', () => {
    expect(datesFrom('2026-01-07', ['Mon', 'Wed', 'Fri'])).toEqual([
      ['Wed', '2026-01-07'],
      ['Fri', '2026-01-09'],
      ['Mon', '2026-01-12'],
    ])
  })

  it('crosses a month end, a year end and a leap day', () => {
    expect(datesFrom('2026-01-30', ['Sun', 'Mon', 'Fri'])).toEqual([
      ['Fri', '2026-01-30'],
      ['Sun', '2026-02-01'],
      ['Mon', '2026-02-02'],
    ])
    expect(datesFrom('2026-12-30', ['Fri'])).toEqual([['Fri', '2027-01-01']])
    expect(datesFrom('2028-02-28', ['Wed', 'Tue'])).toEqual([
      ['Tue', '2028-02-29'],
      ['Wed', '2028-03-01'],
    ])
  })

  it.each(['America/New_York', 'Pacific/Auckland', 'UTC'])(
    'reads the same calendar days in %s, across its clock changes',
    (zone) => {
      const hostZone = process.env['TZ']
      process.env['TZ'] = zone
      try {
        // New York's clocks change on 2026-03-08, Auckland's on 2026-04-05.
        expect(datesFrom('2026-03-07', ['Sun', 'Mon'])).toEqual([
          ['Sun', '2026-03-08'],
          ['Mon', '2026-03-09'],
        ])
        expect(datesFrom('2026-04-04', ['Sun', 'Mon'])).toEqual([
          ['Sun', '2026-04-05'],
          ['Mon', '2026-04-06'],
        ])
      } finally {
        if (hostZone === undefined) delete process.env['TZ']
        else process.env['TZ'] = hostZone
      }
    },
  )
})

const READING = { day: 'Mon', start: '21:00', minutes: 20 }

/** Each refusal: what was sent, and a word its message must hold so the model can fix it. */
const REFUSALS: readonly (readonly [string, Record<string, unknown>, RegExp])[] = [
  [
    'two sessions on one weekday',
    { ...STRENGTH, exercises: [], sessions: [READING, { ...READING, start: '07:00' }] },
    /Mon/,
  ],
  [
    'an exercise id that is not defined',
    { ...STRENGTH, sessions: [{ ...READING, exercises: ['sq', 'pu', 'pl', 'ghost'] }] },
    /ghost/,
  ],
  [
    'an exercise listed twice in a session',
    { ...STRENGTH, sessions: [{ ...READING, exercises: ['sq', 'pu', 'pl', 'sq'] }] },
    /\bsq\b|Goblet squat/,
  ],
  [
    'two exercises with one id',
    { ...STRENGTH, exercises: [SQUAT, PUSH_UP, PLANK, { ...PLANK, id: 'pu' }] },
    /\bpu\b/,
  ],
  [
    'an exercise no session uses',
    { ...STRENGTH, sessions: [{ ...READING, exercises: ['sq', 'pu'] }] },
    /\bpl\b|Side plank/,
  ],
  ['a date that does not exist', { ...STRENGTH, date: '2026-02-30' }, /2026-02-30|date/i],
  ['a weekly target above its sessions', { ...STRENGTH, weeklyTarget: 3 }, /weeklyTarget.*3.*2/],
  [
    'a first session past the last date there is',
    { ...STRENGTH, exercises: [], date: '9999-12-31', sessions: [{ ...READING, day: 'Sat' }] },
    /Sat.*9999-12-31/,
  ],
  [
    'a time that does not exist',
    { ...STRENGTH, exercises: [], sessions: [{ ...READING, start: '25:00' }] },
    /25:00|time/i,
  ],
  [
    'a session that ends past midnight',
    { ...STRENGTH, exercises: [], sessions: [{ ...READING, start: '23:30', minutes: 45 }] },
    /midnight/i,
  ],
  [
    'an exercise block among the common blocks',
    {
      ...STRENGTH,
      details: [
        {
          id: 'x',
          kind: 'exercise',
          plan: { routes: [{ id: 'r', name: 'Main', items: [{ ...SQUAT, id: 'i' }] }] },
        },
      ],
    },
    /exercise/i,
  ],
]

describe('buildHabitProposal: refusals', () => {
  it.each(REFUSALS)('refuses %s, in words the model can act on', (_, input, named) => {
    const error = errorOf(input)
    expect(error).toMatch(named)
    expect(error).not.toMatch(/[{}]|"code"/)
  })

  it('says something different for each of them', () => {
    const errors = REFUSALS.map(([, input]) => errorOf(input))
    expect(new Set(errors).size).toBe(REFUSALS.length)
  })

  it.each([
    ['with no name', { id: 'sq', dose: SETS }],
    ['with an empty name', { ...SQUAT, name: '' }],
    ['with no dose', { id: 'sq', name: 'Goblet squat' }],
    ['with a dose of no known kind', { ...SQUAT, dose: { kind: 'forever' } }],
    ['with more least reps than most', { ...SQUAT, dose: { ...SETS, repsMin: 13 } }],
  ])('refuses an exercise %s', (_, exercise) => {
    const error = errorOf({
      ...STRENGTH,
      sessions: [{ ...READING, exercises: ['sq'] }],
      exercises: [exercise],
    })
    expect(error).not.toBe('')
    expect(error).not.toMatch(/"code"/)
  })

  // `edited` says a person changed the plan by hand, so only the server may set it.
  it.each(['edited', 'shared', 'notes'])('refuses an exercise with the unknown key %s', (key) => {
    const error = errorOf({
      ...STRENGTH,
      exercises: [{ ...SQUAT, [key]: true }, PUSH_UP, PLANK],
    })
    expect(error).toContain('sq')
    expect(error).toContain(key)
    expect(error).not.toMatch(/[{}]|"code"/)
  })

  // The card reads the output with `parseHabitProposal`, so nothing it would refuse may pass.
  it.each([
    ['no title', { ...STRENGTH, title: '' }],
    ['a title too long to store', { ...STRENGTH, title: 'x'.repeat(5000) }],
    [
      'a session title too long to store',
      { ...STRENGTH, exercises: [], sessions: [{ ...READING, title: 'x'.repeat(5000) }] },
    ],
    ['too few weeks', { ...STRENGTH, weeks: 1 }],
    ['a target of none', { ...STRENGTH, weeklyTarget: 0 }],
  ])('refuses %s, which no card could draw', (_, input) => {
    const error = errorOf(input)
    expect(error).not.toBe('')
    expect(error).not.toMatch(/"code"/)
  })

  it.each(['9999-12-31', '9999-12-28', '0001-01-01', '0099-01-01'])(
    'answers a drawable habit or a plain error from %s',
    (date) => {
      for (const day of ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) {
        const built = build({ title: 'Walk', date, sessions: [{ ...READING, day }] })
        if (built.ok) expect(parseHabitProposal(built.proposal)).toEqual(built.proposal)
        else expect(built.error).not.toMatch(/[+{}]|"code"/)
      }
    },
  )

  it('names the exercise and the field when a dose is wrong', () => {
    const error = errorOf({
      ...STRENGTH,
      exercises: [SQUAT, { ...PUSH_UP, dose: { ...SETS, sets: 'three' } }, PLANK],
    })
    expect(error).toContain('pu')
    expect(error).toContain('sets')
  })

  it('refuses a common block that is not valid', () => {
    const insecure = { id: 'l', kind: 'link', label: 'Guide', url: 'http://example.com' }
    expect(build({ ...STRENGTH, details: [insecure] }).ok).toBe(false)
  })

  it('takes a session that ends in the last minute of the day, and none that ends at midnight', () => {
    const late = (minutes: number): Built =>
      build({
        title: 'Wind down',
        date: '2026-01-05',
        sessions: [{ day: 'Mon', start: '23:00', minutes }],
      })
    expect(late(59)).toMatchObject({ ok: true, proposal: { sessions: [{ end: '23:59' }] } })
    expect(late(60).ok).toBe(false)
  })
})

describe('buildHabitProposal: diagrams', () => {
  const withDiagram = (diagram: unknown): Record<string, unknown> => ({
    ...STRENGTH,
    exercises: [{ ...SQUAT, diagram }, PUSH_UP, PLANK],
  })

  it('keeps a good one and reports nothing', () => {
    const proposal = proposalOf(withDiagram(SQUAT_DIAGRAM))
    expect(itemsOf(proposal, 0)[0]).toMatchObject({ diagram: SQUAT_DIAGRAM })
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('drops a bad one, reports it, and still proposes the exercise', () => {
    const proposal = proposalOf(withDiagram(BAD_DIAGRAM))
    expect(itemsOf(proposal, 0)[0]).toMatchObject({ name: 'Goblet squat', dose: SETS })
    expect(itemsOf(proposal, 0)[0]).not.toHaveProperty('diagram')
    expect(itemsOf(proposal, 1)[1]).not.toHaveProperty('diagram')
    expect(reportMessage).toHaveBeenCalled()
    expect(vi.mocked(reportMessage).mock.calls[0]![0]).toMatch(/diagram/i)
  })
})

describe('buildHabitProposal: circuit part diagrams', () => {
  const part = (id: string, diagram?: unknown) => ({
    id,
    name: `Part ${id}`,
    dose: SETS,
    ...(diagram !== undefined && { diagram }),
  })
  const withCircuit = (...parts: readonly unknown[]): Record<string, unknown> => ({
    ...STRENGTH,
    exercises: [
      { id: 'sq', name: 'Finisher', dose: { kind: 'circuit', rounds: 3, parts } },
      PUSH_UP,
      PLANK,
    ],
  })
  const partsOf = (input: Record<string, unknown>) => {
    const item = itemsOf(proposalOf(input), 0)[0]!
    if (item.dose?.kind !== 'circuit') throw new Error('no circuit')
    return item.dose.parts
  }

  it('drops a bad one alone, reports it, and keeps the part and its good neighbour', () => {
    const parts = partsOf(withCircuit(part('a', BAD_DIAGRAM), part('b', SQUAT_DIAGRAM)))
    expect(parts[0]).toMatchObject({ name: 'Part a', dose: SETS })
    expect(parts[0]).not.toHaveProperty('diagram')
    expect(parts[1]).toMatchObject({ name: 'Part b', diagram: SQUAT_DIAGRAM })
    expect(vi.mocked(reportMessage).mock.calls[0]![0]).toMatch(/diagram/i)
  })

  it('still refuses a circuit part that is wrong in anything else', () => {
    const error = errorOf(withCircuit({ ...part('a', BAD_DIAGRAM), name: '' }, part('b')))
    expect(error).toContain('sq')
    expect(error).toContain('name')
  })
})

describe('buildHabitProposal: faults', () => {
  it('lets a real fault through instead of telling the model it was its mistake', () => {
    vi.mocked(reportMessage).mockImplementationOnce(() => {
      throw new Error('reporting is down')
    })
    expect(() =>
      build({ ...STRENGTH, exercises: [{ ...SQUAT, diagram: BAD_DIAGRAM }, PUSH_UP, PLANK] }),
    ).toThrow('reporting is down')
  })
})

describe('parseHabitProposal', () => {
  const proposal = (): HabitProposal =>
    proposalOf({ ...STRENGTH, weeks: 8, description: 'Easy start', details: [NOTE] })
  const withSession = (fields: Record<string, unknown>): unknown => ({
    ...proposal(),
    sessions: [{ ...proposal().sessions[0], ...fields }],
  })

  it('reads back what the tool built, also after it was stored as JSON', () => {
    expect(parseHabitProposal(proposal())).toEqual(proposal())
    expect(parseHabitProposal(JSON.parse(JSON.stringify(proposal())))).toEqual(proposal())
  })

  it('answers null for a tool error and for anything that is no proposal', () => {
    for (const output of [{ error: 'Two sessions on Mon' }, null, undefined, 'habit', 3, [], {}]) {
      expect(parseHabitProposal(output)).toBeNull()
    }
  })

  it('answers null for an unknown key, on the habit or on a session', () => {
    expect(parseHabitProposal({ ...proposal(), userId: 'u2' })).toBeNull()
    expect(parseHabitProposal(withSession({ visibility: 'public' }))).toBeNull()
  })

  it('answers null for a field that is missing or out of shape', () => {
    expect(parseHabitProposal({ ...proposal(), title: undefined })).toBeNull()
    expect(parseHabitProposal({ ...proposal(), sessions: [] })).toBeNull()
    expect(parseHabitProposal({ ...proposal(), date: 'Monday' })).toBeNull()
    expect(parseHabitProposal(withSession({ start: '25:00' }))).toBeNull()
    expect(parseHabitProposal(withSession({ day: 'Monday' }))).toBeNull()
    expect(parseHabitProposal(withSession({ details: [{ id: 'x', kind: 'poem' }] }))).toBeNull()
  })

  it('answers null for two sessions on one weekday', () => {
    const [monday] = proposal().sessions
    const twice = [monday, { ...monday, start: '07:00', end: '07:30' }]
    expect(parseHabitProposal({ ...proposal(), sessions: twice })).toBeNull()
    const nextWeek = [monday, { ...monday, date: '2026-01-12' }]
    expect(parseHabitProposal({ ...proposal(), sessions: nextWeek })).toBeNull()
  })

  it('answers null for a length that is not the time from start to end', () => {
    expect(parseHabitProposal(withSession({ minutes: 600 }))).toBeNull()
    expect(parseHabitProposal(withSession({ end: '18:45' }))).toBeNull()
    expect(parseHabitProposal(withSession({ end: '18:45', minutes: 45 }))).not.toBeNull()
  })

  it('answers null for a day that is not the day of its date', () => {
    expect(parseHabitProposal(withSession({}))).not.toBeNull()
    expect(parseHabitProposal(withSession({ day: 'Tue' }))).toBeNull()
    expect(parseHabitProposal(withSession({ date: '2026-01-06' }))).toBeNull()
  })
})

describe('habitProposalSummaryForModel', () => {
  it('says what was proposed: the habit, its days and times, and a line per block', () => {
    const summary = JSON.stringify(
      habitProposalSummaryForModel(proposalOf({ ...STRENGTH, weeks: 8, details: [NOTE] })),
    )
    for (const part of [
      'Strength basics',
      '2026-01-05',
      'Mon',
      '18:00',
      '18:30',
      'Wed',
      '19:15',
      '2 items · Goblet squat, Incline push-up',
      '2 items · Side plank, Goblet squat',
      'Bring water',
    ]) {
      expect(summary).toContain(part)
    }
    expect(summary).toMatch(/\b8\b/)
  })

  it('never carries the raw plan', () => {
    const summary = JSON.stringify(
      habitProposalSummaryForModel(
        proposalOf({
          ...STRENGTH,
          exercises: [{ ...SQUAT, diagram: SQUAT_DIAGRAM }, PUSH_UP, PLANK],
        }),
      ),
    )
    for (const raw of ['routes', 'dose', 'repsMin', 'diagram', 'shapes', 'cues', 'Heels down']) {
      expect(summary).not.toContain(raw)
    }
  })

  it("names a session's own title beside its day and time", () => {
    const [first, ...rest] = STRENGTH.sessions
    const { sessions } = habitProposalSummaryForModel(
      proposalOf({ ...STRENGTH, sessions: [{ ...first!, title: 'Lower body' }, ...rest] }),
    )
    expect(sessions[0]).toContain('2026-01-05 18:00-18:30 Lower body')
  })
})
