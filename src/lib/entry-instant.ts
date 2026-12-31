import { wallClockToUtc } from '@/lib/series-generation'

const NOON_HOUR = 12

/** Now for today; 12:00 in the viewer zone for a backfilled day (orders it within that day). */
export function occurredAt(date: string, today: string, zone: string, now: Date): Date {
  if (date === today) return now
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  return wallClockToUtc(zone, year, month - 1, day, NOON_HOUR, 0, 0, 0)
}
