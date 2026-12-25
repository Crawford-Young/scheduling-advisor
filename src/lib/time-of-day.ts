// 'HH:MM' strings <-> minutes since midnight, for the wake/sleep editors
// (Settings and the first run). Shared so the two never disagree.
import { formatTimeOfDay } from '@/lib/pattern-label'

const MINUTES_PER_HOUR = 60
const TIME_PAD_LENGTH = 2

/** 545 → '09:05'. */
export function minutesToTimeString(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / MINUTES_PER_HOUR)
  const minutes = totalMinutes % MINUTES_PER_HOUR
  return `${String(hours).padStart(TIME_PAD_LENGTH, '0')}:${String(minutes).padStart(TIME_PAD_LENGTH, '0')}`
}

/** The time as the person's clock setting reads it: '09:05', or '9:05 AM'. */
export function clockTime(totalMinutes: number, use24h: boolean): string {
  return use24h ? minutesToTimeString(totalMinutes) : formatTimeOfDay(totalMinutes, false)
}

/** '09:05' → 545; a malformed part reads as 0, never NaN. */
export function timeStringToMinutes(value: string): number {
  const [hours = 0, minutes = 0] = value.split(':').map((part) => Number(part) || 0)
  return hours * MINUTES_PER_HOUR + minutes
}
