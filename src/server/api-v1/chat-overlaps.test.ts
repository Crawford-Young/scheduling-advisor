import { beforeEach, describe, expect, it, vi } from 'vitest'

// The warning under a card to add. That only the caller's own events are read
// is in tests/integration/api-v1-chat-cards.pg.test.ts.
const m = vi.hoisted(() => ({ read: vi.fn(), logError: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: m.logError } }))
vi.mock('@/server/queries/events-in-range', () => ({ readEventsInRange: m.read }))

import { buildHabitProposal } from '@/lib/chat/habit-proposal'
import { cardsFromTool, type NewChatCard } from './chat-cards'
import { withOverlapNote } from './chat-overlaps'

const ZONE = 'Asia/Tokyo'
const NOW = new Date('2027-01-01T00:00:00Z')
const ROW = { title: 'Row', date: '2027-03-01', start: '09:00', end: '10:00' }

function card(toolName: string, output: unknown): NewChatCard {
  const clock = { now: NOW, use24h: true }
  return cardsFromTool({ toolName, output, timeZone: ZONE, clock })[0]!
}

function fixed(title: string, start: string, end: string, rest: object = {}) {
  return { id: title, title, start, end, fixed: true, allDay: false, ...rest }
}

beforeEach(() => {
  vi.resetAllMocks()
  m.read.mockResolvedValue([])
})

describe('an event to add', () => {
  it('is warned of a fixed event at its time in the zone of the turn', async () => {
    // 09:00 to 10:00 in Tokyo is midnight to one in UTC.
    m.read.mockResolvedValue([
      fixed('Work', '2027-03-01T00:30:00.000Z', '2027-03-01T02:00:00.000Z'),
      fixed('Lunch', '2027-03-01T01:00:00.000Z', '2027-03-01T03:00:00.000Z'),
      fixed('Loose', '2027-03-01T00:30:00.000Z', '2027-03-01T02:00:00.000Z', { fixed: false }),
    ])
    const plain = card('proposeEvent', ROW)
    expect(await withOverlapNote('u1', plain)).toEqual({
      ...plain,
      notes: ['This overlaps a fixed event: Work.'],
    })
    expect(m.read).toHaveBeenCalledExactlyOnceWith('u1', {
      dayStart: '2027-02-28T15:00:00.000Z',
      dayEnd: '2027-03-01T15:00:00.000Z',
    })
  })

  it('is left as it is when it overlaps none', async () => {
    const plain = card('proposeEvent', ROW)
    expect(await withOverlapNote('u1', plain)).toBe(plain)
  })

  it('is left as it is when the calendar cannot be read, with no words of it in the log', async () => {
    m.read.mockRejectedValue(new Error('Row'))
    const plain = card('proposeEvent', ROW)
    expect(await withOverlapNote('u1', plain)).toBe(plain)
    expect(m.logError).toHaveBeenCalledOnce()
    expect(JSON.stringify(m.logError.mock.calls)).not.toContain('Row')
  })
})

it('a habit is warned of its whole first week, in one read, each title once', async () => {
  const sessions = (['Mon', 'Wed', 'Fri'] as const).map((day) => ({
    day,
    start: '09:00',
    minutes: 60,
  }))
  const built = buildHabitProposal({ title: 'Swim', date: '2027-03-01', sessions }, false)
  if (!built.ok) throw new Error(built.error)
  m.read.mockResolvedValue([
    fixed('Work', '2027-03-01T00:30:00.000Z', '2027-03-01T02:00:00.000Z'),
    fixed('Tuesday', '2027-03-02T00:30:00.000Z', '2027-03-02T02:00:00.000Z'),
    fixed('Work', '2027-03-05T00:30:00.000Z', '2027-03-05T02:00:00.000Z'),
  ])
  const { notes } = await withOverlapNote('u1', card('proposeHabit', built.proposal))
  expect(notes).toEqual(['This overlaps a fixed event: Work.'])
  expect(m.read).toHaveBeenCalledExactlyOnceWith('u1', {
    dayStart: '2027-02-28T15:00:00.000Z',
    dayEnd: '2027-03-05T15:00:00.000Z',
  })
})

it('any other card is not looked up', async () => {
  const measureId = '3c000000-0000-4000-8000-00000000003c'
  const entry = { measureId, measureName: 'Pages', amount: '5 pages', value: 5, date: ROW.date }
  const plain = card('proposeMeasureEntry', entry)
  expect(plain.kind).toBe('measure_entry')
  expect(await withOverlapNote('u1', plain)).toBe(plain)
  expect(m.read).not.toHaveBeenCalled()
})
