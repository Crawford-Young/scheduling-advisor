'use client'
import * as React from 'react'
import { formatTimeOfDay } from '@/components/ui-shims/time-range-input'
import { friendlyDay } from '@/lib/friendly-day'

// The person's 24-hour setting, for what the app shell draws far from any page
// that reads it: the chat's cards and calendars, and the reminder card.
const Use24hContext = React.createContext(false)

interface ClockSettingProviderProps {
  readonly use24h: boolean
  readonly children: React.ReactNode
}

export function ClockSettingProvider({
  use24h,
  children,
}: ClockSettingProviderProps): React.JSX.Element {
  return <Use24hContext.Provider value={use24h}>{children}</Use24hContext.Provider>
}

/** Whether the person reads times on a 24-hour clock. */
export function useUse24h(): boolean {
  return React.useContext(Use24hContext)
}

/** Words the days and the times a proposal carries, as the person reads them. */
export interface ProposalWhen {
  /** "Mon, Dec 28" for a 'YYYY-MM-DD' date. */
  readonly day: (date: string) => string
  /** "6:00 PM", or "18:00" by the 24-hour clock, for an 'HH:MM' time. */
  readonly time: (time: string) => string
  /** "6:00 PM – 6:30 PM", or "18:00 – 18:30". */
  readonly times: (start: string, end: string) => string
}

export function useProposalWhen(): ProposalWhen {
  const use24h = useUse24h()
  const time = (value: string): string => formatTimeOfDay(value, use24h)
  return {
    day: (date) => friendlyDay(date, new Date()),
    time,
    times: (start, end) => `${time(start)} – ${time(end)}`,
  }
}
