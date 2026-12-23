import { describe, it, expect } from 'vitest'
import { computeUntilFromCount } from '@/lib/chat/proposal-until'
import { CHAT_TOOL_DEFINITIONS } from '@/lib/chat/tool-definitions'
import { WEEKDAY_ORDER } from '@/lib/chat/weekdays'
import { generateSeriesSeeds, type GenerationSeries } from '@/lib/series-generation'

// "Mon, Wed and Fri this week": one weekly proposal that ends after its first week.
describe('a weekly proposal with a count of 1', () => {
  const MINUTES_PER_HOUR = 60

  it('gives each of its weekdays once, and nothing after the first week', () => {
    const { date, recurrence, recurrenceDays, recurrenceCount } =
      CHAT_TOOL_DEFINITIONS.proposeEvent.inputSchema.parse({
        title: 'Stretching',
        date: '2031-06-02',
        start: '18:00',
        end: '18:20',
        recurrence: 'weekly',
        recurrenceDays: ['Mon', 'Wed', 'Fri'],
        recurrenceCount: 1,
      })
    const series = {
      title: 'Stretching',
      details: [],
      dayVariants: [],
      freq: recurrence,
      weekdays: recurrenceDays!.map((day) => WEEKDAY_ORDER.indexOf(day)),
      startMinutes: 18 * MINUTES_PER_HOUR,
      durationMin: 20,
      timeZone: 'UTC',
      until: new Date(`${computeUntilFromCount(date, 'weekly', recurrenceCount!)}T23:59:59.999Z`),
      generatedThrough: null,
    } as unknown as GenerationSeries
    const window = {
      from: new Date('2031-06-02T00:00:00.000Z'),
      to: new Date('2031-07-28T00:00:00.000Z'),
    }
    const starts = generateSeriesSeeds({ series, window }).map(({ startAt }) =>
      startAt!.toISOString(),
    )
    expect(starts).toEqual([
      '2031-06-02T18:00:00.000Z',
      '2031-06-04T18:00:00.000Z',
      '2031-06-06T18:00:00.000Z',
    ])
  })
})
