import { describe, expect, it } from 'vitest'
import { reminderPush, reminderTopic } from './reminder-push'

const ID = '5a000000-0000-4000-8000-00000000005a'
const START = new Date('2026-12-22T15:00:00.000Z')
const BEFORE = new Date('2026-12-22T14:50:00.000Z')
const AFTER = new Date('2026-12-22T15:04:30.000Z')

function body(
  timeZone: string,
  use24h: boolean,
  now: Date = BEFORE,
  startAt: Date = START,
): string {
  return reminderPush({ id: ID, title: 'Strength', startAt, timeZone, use24h }, now).body
}

describe('reminderPush', () => {
  it('carries the title, the session link and a tag per event', () => {
    expect(
      reminderPush(
        { id: ID, title: 'Strength', startAt: START, timeZone: 'America/New_York', use24h: false },
        BEFORE,
      ),
    ).toEqual({
      title: 'Strength',
      body: 'Starts at 10:00 AM',
      url: `/sessions/${ID}`,
      tag: ID,
    })
  })

  it("shows the clock time in the person's zone and format", () => {
    expect(body('Asia/Tokyo', true)).toBe('Starts at 00:00')
    expect(body('Asia/Tokyo', false)).toBe('Starts at 12:00 AM')
    expect(body('Etc/UTC', true)).toBe('Starts at 15:00')
  })

  it('says started once the start has passed', () => {
    expect(body('America/New_York', false, AFTER)).toBe('Started at 10:00 AM')
    expect(body('America/New_York', false, START)).toBe('Started at 10:00 AM')
  })

  it.each([
    ['never chosen', 'UTC'],
    ['unreadable', 'Mars/Olympus'],
  ])('counts minutes instead of naming a clock time when the zone is %s', (_label, zone) => {
    expect(body(zone, false)).toBe('Starts in 10 minutes')
    expect(body(zone, false, new Date(START.getTime() - 61_000))).toBe('Starts in 2 minutes')
    expect(body(zone, false, new Date(START.getTime() - 1))).toBe('Starts in 1 minute')
    expect(body(zone, false, START)).toBe('Starting now')
    expect(body(zone, false, AFTER)).toBe('Started 4 minutes ago')
    expect(body(zone, false, new Date(START.getTime() + 60_000))).toBe('Started 1 minute ago')
  })
})

describe('reminderTopic', () => {
  it('is the event id in the 32 characters a push topic allows', () => {
    expect(reminderTopic(ID)).toBe('5a00000000004000800000000000005a')
    expect(reminderTopic(ID)).toMatch(/^[A-Za-z0-9_-]{1,32}$/)
  })
})
