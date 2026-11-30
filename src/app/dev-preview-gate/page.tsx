'use client'

// TEMPORARY visual-gate harness — chat-ux-w1 T3 week-strip gate.
// Renders the real EventProposalCard + DayProposalPreview composition at the
// popup's exact 380px width with fixture proposals. DELETE BEFORE COMMIT.

import * as React from 'react'

import { DayProposalPreview } from '@/components/chat/day-proposal-preview'
import { EventProposalCard } from '@/components/chat/event-proposal-card'
import type { DayOfWeek, RecurrenceFrequency } from '@/lib/chat/weekdays'

const PAD_WIDTH = 2
const PAD_CHAR = '0'
const MONTH_OFFSET = 1

function localToday(): string {
  const now = new Date()
  const month = String(now.getMonth() + MONTH_OFFSET).padStart(PAD_WIDTH, PAD_CHAR)
  const day = String(now.getDate()).padStart(PAD_WIDTH, PAD_CHAR)
  return `${now.getFullYear()}-${month}-${day}`
}

interface Fixture {
  readonly label: string
  readonly title: string
  readonly start: string
  readonly end: string
  readonly recurrence?: RecurrenceFrequency
  readonly recurrenceDays?: readonly DayOfWeek[]
  readonly recurrenceCount?: number
}

const FIXTURES: readonly Fixture[] = [
  {
    label: 'Weekly Mon/Wed/Fri · 8 weeks (week strip + extent footer)',
    title: 'Gym session',
    start: '09:00',
    end: '10:00',
    recurrence: 'weekly',
    recurrenceDays: ['Mon', 'Wed', 'Fri'],
    recurrenceCount: 8,
  },
  {
    label: 'Daily · 5 days (week strip, count-bounded)',
    title: 'Morning run',
    start: '07:00',
    end: '07:45',
    recurrence: 'daily',
    recurrenceCount: 5,
  },
  {
    label: 'Weekly, unbounded (repeats indefinitely footer)',
    title: 'Team sync',
    start: '14:00',
    end: '15:00',
    recurrence: 'weekly',
    recurrenceDays: ['Tue', 'Thu'],
  },
  {
    label: 'Monthly · 6 (single-day mode + monthly footer)',
    title: 'Rent reminder',
    start: '18:00',
    end: '18:30',
    recurrence: 'monthly',
    recurrenceCount: 6,
  },
  {
    label: 'Non-recurring (single-day mode, byte-equivalent baseline)',
    title: 'Dentist',
    start: '11:00',
    end: '12:00',
  },
]

export default function DevPreviewGatePage(): React.JSX.Element {
  const anchor = localToday()
  return (
    <main className="bg-background min-h-screen space-y-8 p-8">
      <h1 className="text-foreground text-lg font-semibold">
        T3 visual gate — week-strip candidates @ 380px (anchor {anchor})
      </h1>
      {FIXTURES.map((fixture) => (
        <section key={fixture.label} className="space-y-2">
          <p className="text-muted-foreground text-sm">{fixture.label}</p>
          <div className="border-border w-[380px] rounded-lg border p-3">
            <EventProposalCard
              title={fixture.title}
              date={anchor}
              start={fixture.start}
              end={fixture.end}
              recurrence={fixture.recurrence}
              recurrenceDays={fixture.recurrenceDays}
              recurrenceCount={fixture.recurrenceCount}
              onConfirmed={() => undefined}
              onDenied={() => undefined}
              preview={
                <DayProposalPreview
                  date={anchor}
                  proposal={{ title: fixture.title, start: fixture.start, end: fixture.end }}
                  state="ghost"
                  recurrence={fixture.recurrence}
                  recurrenceDays={fixture.recurrenceDays}
                  recurrenceCount={fixture.recurrenceCount}
                />
              }
            />
          </div>
        </section>
      ))}
    </main>
  )
}
