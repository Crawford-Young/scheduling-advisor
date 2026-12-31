import { describe, expect, it } from 'vitest'
import { chatCardSchema } from '@/lib/api-v1/contract'
import { buildHabitProposal } from '@/lib/chat/habit-proposal'
import { cardsFromTool, cardWrite, type CardWrite, type ToolCard } from '@/server/api-v1/chat-cards'

const ID = '0b7c4f0e-3c55-4d2e-9f0a-6a1f1f0f2a11'
const EVENT_ID = '5d1b8c3a-7f64-4c0b-8a55-2f3f5f1e9b22'
const MEASURE_ID = '9a2e6d41-1b0f-4f5c-b6b0-7c1d2e3f4a33'
const VERSION = 'a'.repeat(64)
const ZONE = 'America/New_York'
const CLOCK = { now: new Date('2027-07-01T12:00:00Z'), use24h: false }

function cards(toolName: string, output: unknown): ReturnType<typeof cardsFromTool> {
  const asked: ToolCard = { toolName, output, timeZone: ZONE, clock: CLOCK }
  const drawn = cardsFromTool(asked)
  // Whatever a tool gives, the app gets the shape the contract names.
  for (const card of drawn) chatCardSchema.parse({ id: ID, ...card })
  return drawn
}

/** The write a card asks for once the app sent it back, as JSON carries it. */
function sentBack(toolName: string, output: unknown): CardWrite | null {
  const [card] = cards(toolName, output)
  if (card === undefined || card.kind === 'other') throw new Error('no card to send back')
  const proposal = JSON.parse(JSON.stringify(card.proposal)) as Record<string, unknown>
  return cardWrite({ id: ID, kind: card.kind, proposal })
}

const EVENT = { title: 'Practice', date: '2027-07-07', start: '18:00', end: '18:45' }

describe('an event to add', () => {
  it('is worded as the website words it', () => {
    expect(cards('proposeEvent', { ...EVENT, description: 'Scales' })).toEqual([
      {
        kind: 'add_event',
        action: 'add',
        title: 'Practice',
        before: [],
        lines: ['Wed, Jul 7 · 6:00 PM – 6:45 PM', 'Scales'],
        notes: [],
        proposal: { ...EVENT, description: 'Scales', timeZone: ZONE },
      },
    ])
  })

  it('names how it repeats and its template', () => {
    const output = {
      ...EVENT,
      recurrence: 'weekly',
      recurrenceDays: ['Mon', 'Wed'],
      recurrenceCount: 4,
      color: null,
      details: [{ id: 'n1', kind: 'note', text: 'Bring the book', shared: false }],
      templateName: 'Music',
    }
    expect(cards('proposeEvent', output)[0]?.lines).toEqual([
      'Wed, Jul 7 · 6:00 PM – 6:45 PM',
      'Repeats weekly · Mon · Wed · 4 weeks',
      'From template: Music',
    ])
  })

  it('comes back as one event under the id of the card, in the zone it was made in', () => {
    const details = [{ id: 'n1', kind: 'note', text: 'Bring the book', shared: false }]
    expect(sentBack('proposeEvent', { ...EVENT, details, color: '#112233' })).toEqual({
      to: 'event',
      input: {
        id: ID,
        title: 'Practice',
        startAt: '2027-07-07T22:00:00.000Z',
        endAt: '2027-07-07T22:45:00.000Z',
        details,
        color: '#112233',
      },
      summary: 'Practice — 2027-07-07 18:00–18:45',
    })
  })

  it('comes back as a series when it repeats', () => {
    expect(sentBack('proposeEvent', { ...EVENT, recurrence: 'daily', recurrenceCount: 3 })).toEqual(
      {
        to: 'series',
        input: {
          id: ID,
          title: 'Practice',
          freq: 'daily',
          startMinutes: 1080,
          durationMin: 45,
          timeZone: ZONE,
          anchorStartAt: '2027-07-07T22:00:00.000Z',
          until: new Date('2027-07-10T03:59:59.999Z'),
        },
        summary: 'Practice — 2027-07-07 18:00–18:45 (recurring)',
      },
    )
  })

  it.each([
    ['a day that is not on the calendar', { date: '2027-02-30' }],
    ['an end before its start', { end: '17:00' }],
    ['a zone nobody has', { timeZone: 'Mars/Base' }],
    ['no zone', { timeZone: undefined }],
    ['a time the clocks skip', { date: '2027-03-14', start: '02:30', end: '03:30' }],
    ['text no database holds', { title: 'a\u0000b' }],
    ['blocks of no known kind', { details: [{ id: 'x', kind: 'html', html: '<b>' }] }],
    ['a field of its own', { userId: 'someone' }],
  ])('is refused with %s', (_, changed) => {
    const proposal = { ...EVENT, timeZone: ZONE, ...changed }
    expect(cardWrite({ id: ID, kind: 'add_event', proposal })).toBeNull()
  })

  it('is only to read when its output is not what the tool gives', () => {
    expect(cards('proposeEvent', { ...EVENT, start: 'late' })).toEqual([
      expect.objectContaining({
        kind: 'other',
        proposal: null,
        title: 'Practice — 2027-07-07 late–18:45',
      }),
    ])
  })
})

describe('an event to change', () => {
  const MOVE = {
    entityType: 'event',
    entityId: EVENT_ID,
    operation: 'update',
    action: 'Move Practice',
    date: '2027-07-08',
    time: '18:00–18:45',
    detail: 'Was 2027-07-07 18:00–18:45',
    changes: { startAt: '2027-07-08T22:00:00.000Z', endAt: '2027-07-08T22:45:00.000Z' },
    version: VERSION,
  }
  const DELETE = {
    entityType: 'event',
    entityId: EVENT_ID,
    operation: 'delete',
    action: 'Delete Practice',
    date: '2027-07-07',
    time: '18:00–18:45',
    version: VERSION,
  }

  it('shows a move as it is now and as it would be', () => {
    expect(cards('proposeAction', MOVE)).toEqual([
      {
        kind: 'change_event',
        action: 'move',
        title: 'Practice',
        before: ['2027-07-07 · 18:00–18:45'],
        lines: ['2027-07-08 · 18:00–18:45'],
        notes: [],
        proposal: {
          operation: 'update',
          entityId: EVENT_ID,
          version: VERSION,
          changes: MOVE.changes,
          timeZone: ZONE,
          shown: {
            action: 'Move Practice',
            date: '2027-07-08',
            time: '18:00–18:45',
            detail: 'Was 2027-07-07 18:00–18:45',
          },
        },
      },
    ])
  })

  it('names every other change on a line of its own', () => {
    const output = {
      ...MOVE,
      action: 'Change Practice',
      detail: 'Rename to A · B · Location: Hall · Mark done',
      changes: { title: 'A · B', location: 'Hall', status: 'completed' },
    }
    expect(cards('proposeAction', output)[0]).toMatchObject({
      action: 'change',
      before: [],
      lines: ['2027-07-08 · 18:00–18:45', 'Rename to A · B', 'Location: Hall', 'Mark done'],
    })
  })

  it('shows what a delete takes away, and nothing after it', () => {
    expect(cards('proposeAction', DELETE)[0]).toMatchObject({
      action: 'delete',
      title: 'Practice',
      before: ['2027-07-07 · 18:00–18:45'],
      lines: [],
    })
  })

  it('has no line of time when the event has none', () => {
    const unscheduled = { ...DELETE, date: undefined, time: undefined }
    expect(cards('proposeAction', unscheduled)[0]).toMatchObject({ before: [], lines: [] })
  })

  it('gives a card for every change of one call, what was left out under the last', () => {
    const drawn = cards('proposeChanges', {
      cards: [MOVE, DELETE],
      notes: ['1 event not found, left out.'],
      leftOut: {},
    })
    expect(drawn.map(({ kind, action, notes }) => ({ kind, action, notes }))).toEqual([
      { kind: 'change_event', action: 'move', notes: [] },
      { kind: 'change_event', action: 'delete', notes: ['1 event not found, left out.'] },
    ])
  })

  it('comes back with its change and the words it was shown with', () => {
    expect(sentBack('proposeAction', { ...MOVE, sharingAsked: true })).toEqual({
      to: 'change',
      proposal: {
        operation: 'update',
        entityId: EVENT_ID,
        version: VERSION,
        changes: MOVE.changes,
        sharingAsked: true,
      },
      timeZone: ZONE,
      shown: {
        action: 'Move Practice',
        date: '2027-07-08',
        time: '18:00–18:45',
        detail: 'Was 2027-07-07 18:00–18:45',
      },
    })
    expect(sentBack('proposeAction', DELETE)).toMatchObject({
      proposal: { operation: 'delete', entityId: EVENT_ID, version: VERSION },
    })
  })

  it.each([
    ['no version', { version: 'x' }],
    ['a field nobody may change', { changes: { userId: 'someone' } }],
    ['no change', { changes: {} }],
    ['words of another change', { shown: { action: 'Delete Practice' } }],
    ['no words', { shown: undefined }],
  ])('is refused with %s', (_, changed) => {
    const [card] = cards('proposeAction', MOVE)
    const proposal = { ...card!.proposal, ...changed }
    expect(cardWrite({ id: ID, kind: 'change_event', proposal })).toBeNull()
  })

  it('is only to read when it names no version to check', () => {
    const old = { ...MOVE, version: undefined }
    expect(cards('proposeAction', old)[0]).toMatchObject({
      kind: 'other',
      title: 'Move Practice · 2027-07-08 · 18:00–18:45 · Was 2027-07-07 18:00–18:45',
    })
  })
})

describe('a habit', () => {
  const built = buildHabitProposal(
    {
      title: 'Practice',
      description: 'Every week',
      date: '2027-07-05',
      weeks: 4,
      sessions: [
        { day: 'Mon', start: '18:00', minutes: 30 },
        { day: 'Wed', start: '07:00', minutes: 45, title: 'Long one' },
      ],
      details: [{ id: 'x', kind: 'note', text: 'Slowly' }],
    },
    true,
  )
  if (!built.ok) throw new Error(built.error)
  const HABIT = built.proposal

  it('shows its week', () => {
    expect(cards('proposeHabit', HABIT)).toEqual([
      expect.objectContaining({
        kind: 'habit',
        action: 'create',
        title: 'Practice',
        before: [],
        lines: [
          'Mon · Wed · 2 a week',
          'Starts Mon, Jul 5 · 4 weeks',
          'Every week',
          'Mon, Jul 5 · 6:00 PM – 6:30 PM',
          'Slowly',
          'Wed, Jul 7 · 7:00 AM – 7:45 AM · Long one',
          'Slowly',
        ],
        proposal: { ...HABIT, timeZone: ZONE },
      }),
    ])
  })

  it('leaves out what it has not got', () => {
    const plain = buildHabitProposal(
      {
        title: 'Walk',
        date: '2027-07-05',
        sessions: [{ day: 'Mon', start: '08:00', minutes: 20 }],
      },
      true,
    )
    expect(cards('proposeHabit', plain.ok && plain.proposal)[0]?.lines).toEqual([
      'Mon · 1 a week',
      'Starts Mon, Jul 5',
      'Mon, Jul 5 · 8:00 AM – 8:20 AM',
    ])
  })

  it('comes back as a tracked series', () => {
    expect(sentBack('proposeHabit', HABIT)).toMatchObject({
      to: 'series',
      input: {
        id: ID,
        tracked: true,
        weeklyTarget: 2,
        weekdays: [1, 3],
        startMinutes: 1080,
        timeZone: ZONE,
        dayVariants: [{ weekday: 3, title: 'Long one', startMinutes: 420, durationMin: 45 }],
        detailsFollowSetting: true,
      },
      summary: 'Practice — habit from 2027-07-05, Mon 18:00–18:30, Wed 07:00–07:45',
    })
  })

  it('is refused when it is not the habit of a card', () => {
    const proposal = { ...HABIT, weeks: 1, timeZone: ZONE }
    expect(cardWrite({ id: ID, kind: 'habit', proposal })).toBeNull()
  })

  it('draws nothing for a refusal', () => {
    expect(cards('proposeHabit', { error: 'no' })).toEqual([])
  })
})

describe('a measure entry', () => {
  const ENTRY = {
    measureId: MEASURE_ID,
    measureName: 'Body weight',
    value: 80.5,
    unit: 'kg',
    date: '2027-07-01',
    amount: '80.5 kg',
  }

  it('shows the amount and the day', () => {
    expect(cards('proposeMeasureEntry', ENTRY)).toEqual([
      {
        kind: 'measure_entry',
        action: 'log',
        title: 'Body weight',
        before: [],
        lines: ['80.5 kg', 'Jul 1, 2027'],
        notes: [],
        proposal: {
          measureId: MEASURE_ID,
          value: 80.5,
          unit: 'kg',
          date: '2027-07-01',
          timeZone: ZONE,
        },
      },
    ])
  })

  it('comes back as an entry of Cy', () => {
    expect(sentBack('proposeMeasureEntry', ENTRY)).toEqual({
      to: 'measure',
      entry: { measureId: MEASURE_ID, value: 80.5, unit: 'kg', date: '2027-07-01', source: 'cy' },
      timeZone: ZONE,
    })
  })

  it.each([
    ['a value below zero', { value: -1 }],
    ['a source of its own', { source: 'manual' }],
    ['no day', { date: undefined }],
  ])('is refused with %s', (_, changed) => {
    const proposal = { measureId: MEASURE_ID, value: 1, date: '2027-07-01', timeZone: ZONE }
    const card = { id: ID, kind: 'measure_entry', proposal: { ...proposal, ...changed } } as const
    expect(cardWrite(card)).toBeNull()
  })

  it('draws nothing for a refusal', () => {
    expect(cards('proposeMeasureEntry', { error: 'no' })).toEqual([])
  })
})

describe('any other tool', () => {
  it.each(['getHabits', 'getWeekSchedule', 'createEvent', 'a tool of tomorrow'])(
    'draws no card for %s',
    (toolName) => {
      expect(cards(toolName, { title: 'x' })).toEqual([])
    },
  )

  it.each(['proposeEvent', 'proposeAction', 'proposeChanges'])(
    'draws none for a refused %s',
    (t) => {
      expect(cards(t, { error: 'Not found' })).toEqual([])
    },
  )

  it.each([
    [
      'showWeekCalendar',
      { weekStart: '2027-07-04', events: [{ title: 'Practice' }, { title: 'Class' }] },
      'Your week',
      ['Practice', 'Class'],
    ],
    [
      'showScheduleSuggestion',
      { taskTitle: 'Practice', slots: [{ label: 'Monday evening' }] },
      'Practice',
      ['Monday evening'],
    ],
    [
      'showLifeBalance',
      { categories: [{ label: 'Work', minutes: 90 }] },
      'Life balance',
      ['Work · 90 min'],
    ],
    ['showWeekCalendar', { events: 'none' }, 'A card from Cy', []],
    ['showTaskCard', { title: 'x' }, 'A card from Cy', []],
  ])('gives the words of %s to read', (toolName, output, title, lines) => {
    expect(cards(toolName, output)).toEqual([
      { kind: 'other', action: null, title, before: [], lines, notes: [], proposal: null },
    ])
  })
})

it.each(['proposeChanges', 'proposeMeasureEntry'])('a refusal of %s draws no card', (toolName) => {
  expect(cards(toolName, { error: 'no' })).toEqual([])
})

it('changes that cannot be read are one card to open on the website', () => {
  expect(cards('proposeChanges', { cards: 'none' })).toMatchObject([{ kind: 'other' }])
})

const SERIES_CARD = {
  seriesId: '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f',
  title: 'Kite practice',
  lines: ['Start: 07:00 → 06:30', 'Length: 60 → 45 min'],
  notes: ['Applies to upcoming sessions.'],
  changes: { startMinutes: 390, durationMin: 45 },
  version: 'a'.repeat(64),
}
const CHOIR_CARD = { ...SERIES_CARD, title: 'Choir', lines: ['Habit: off → on, 2 a week'] }

describe('a change to whole series', () => {
  const output = {
    cards: [SERIES_CARD, CHOIR_CARD],
    notes: ['Chess: Nothing to change.'],
    leftOut: {},
    zones: {},
  }

  it('is a card per series to open on the website, what was left out under the last', () => {
    const other = { kind: 'other', action: null, before: [], proposal: null }
    expect(cards('proposeSeriesChanges', output)).toEqual([
      {
        ...other,
        title: 'Change series Kite practice',
        lines: SERIES_CARD.lines,
        notes: SERIES_CARD.notes,
      },
      {
        ...other,
        title: 'Change series Choir',
        lines: CHOIR_CARD.lines,
        notes: [...CHOIR_CARD.notes, ...output.notes],
      },
    ])
  })

  it.each([{ error: 'No card drawn.' }, { ...output, cards: [{}] }])('draws none for %j', (bad) => {
    expect(cards('proposeSeriesChanges', bad)).toEqual([])
  })
})
