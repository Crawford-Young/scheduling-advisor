import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventProposalCard } from '@/components/chat/event-proposal-card'
import { localDayRange } from '@/lib/chat/day-range'
import { buildSystemPrompt } from '@/lib/chat/system-prompt'
import { CHAT_TOOL_DEFINITIONS } from '@/lib/chat/tool-definitions'
import { createSeriesSchema } from '@/lib/schemas/series'
import { generateSeriesSeeds, type GenerationSeries } from '@/lib/series-generation'
import { createSeries } from '@/server/actions/series'

vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))

const ORIGINAL_TZ = process.env.TZ
const EIGHT_WEEKS_MS = 8 * 7 * 24 * 60 * 60 * 1000
const PLAN = 'Two pages on the day'

type Proposal = Parameters<typeof CHAT_TOOL_DEFINITIONS.proposeEvent.inputSchema.parse>[0]

/** What the real card sends to `createSeries` when a one-week proposal is confirmed. */
async function confirmed(proposal: Readonly<Record<string, unknown>>) {
  const input = CHAT_TOOL_DEFINITIONS.proposeEvent.inputSchema.parse({
    title: 'Journaling',
    start: '18:00',
    end: '18:20',
    description: PLAN,
    recurrence: 'weekly',
    recurrenceCount: 1,
    ...proposal,
  } as Proposal)
  vi.mocked(createSeries).mockReset()
  vi.mocked(createSeries).mockResolvedValue({ data: { id: 'series-1' } } as Awaited<
    ReturnType<typeof createSeries>
  >)
  render(
    <EventProposalCard
      {...input}
      createId="3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c"
      dayRange={localDayRange(input.date)}
      dayLookup={{ status: 'ready', events: [] }}
      onConfirmed={vi.fn()}
      onDenied={vi.fn()}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
  await waitFor(() => expect(createSeries).toHaveBeenCalled())
  return vi.mocked(createSeries).mock.calls[0]![0]
}

/** The starts that input generates over the eight weeks from its first day, as UTC instants. */
function startsOf(sent: unknown, from: string): readonly string[] {
  const { freq, weekdays, startMinutes, durationMin, timeZone, until, anchorStartAt } =
    createSeriesSchema.parse(sent)
  const series = {
    title: 'Journaling',
    details: [],
    dayVariants: [],
    slots: [],
    freq,
    weekdays,
    startMinutes,
    durationMin,
    timeZone,
    until,
    generatedThrough: new Date(anchorStartAt!.getTime() - 1),
  } as unknown as GenerationSeries
  const window = { from: new Date(from), to: new Date(Date.parse(from) + EIGHT_WEEKS_MS) }
  return generateSeriesSeeds({ series, window }).map(({ startAt }) => startAt!.toISOString())
}

// A set of days within one week: one weekly proposal that ends seven days after `date`.
describe('a weekly proposal with a count of 1, through the card', () => {
  afterEach(() => {
    if (ORIGINAL_TZ === undefined) delete process.env.TZ
    else process.env.TZ = ORIGINAL_TZ
  })

  it('gives each weekday once from a Monday start', async () => {
    process.env.TZ = 'UTC'
    const sent = await confirmed({ date: '2031-06-02', recurrenceDays: ['Mon', 'Wed', 'Fri'] })
    expect(startsOf(sent, '2031-06-02T00:00:00.000Z')).toEqual([
      '2031-06-02T18:00:00.000Z',
      '2031-06-04T18:00:00.000Z',
      '2031-06-06T18:00:00.000Z',
    ])
  })

  it('covers the seven days from a mid-week start, so a listed Monday is the next one', async () => {
    process.env.TZ = 'UTC'
    const all = await confirmed({ date: '2031-06-04', recurrenceDays: ['Mon', 'Wed', 'Fri'] })
    expect(startsOf(all, '2031-06-04T00:00:00.000Z')).toEqual([
      '2031-06-04T18:00:00.000Z',
      '2031-06-06T18:00:00.000Z',
      '2031-06-09T18:00:00.000Z',
    ])
  })

  it('gives only the days still wanted when the past one is left out', async () => {
    process.env.TZ = 'UTC'
    const sent = await confirmed({ date: '2031-06-04', recurrenceDays: ['Wed', 'Fri'] })
    expect(startsOf(sent, '2031-06-04T00:00:00.000Z')).toEqual([
      '2031-06-04T18:00:00.000Z',
      '2031-06-06T18:00:00.000Z',
    ])
  })

  it('keeps the wall-clock time and the last day when the clocks change that week', async () => {
    // Berlin goes from UTC+1 to UTC+2 on Sunday 2031-03-30.
    process.env.TZ = 'Europe/Berlin'
    const sent = await confirmed({ date: '2031-03-28', recurrenceDays: ['Fri', 'Sun', 'Thu'] })
    expect(startsOf(sent, '2031-03-27T23:00:00.000Z')).toEqual([
      '2031-03-28T17:00:00.000Z',
      '2031-03-30T16:00:00.000Z',
      '2031-04-03T16:00:00.000Z',
    ])
  })

  it('takes the plan with it in the description', async () => {
    const sent = await confirmed({ date: '2031-06-02', recurrenceDays: ['Mon'] })
    expect(createSeriesSchema.parse(sent).description).toBe(PLAN)
  })

  // `createSeriesFor` tracks a series unless told otherwise (`series.test.ts` holds that default).
  it('leaves tracking to the default for a series, which is on, and Cy never says it is off', async () => {
    const sent = await confirmed({ date: '2031-06-02', recurrenceDays: ['Mon'] })
    expect(sent).not.toHaveProperty('tracked')
    const rule = buildSystemPrompt().split('## Confirmation rule')[1]!.split(/\n## /)[0]
    expect(rule).not.toMatch(/track/i)
  })
})
