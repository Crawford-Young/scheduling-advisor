import type { CacheMode } from '@/storage/week-cache'

/** Where a running session is kept. An account's id goes before the event's once there are any. */
export function runKeyOf(mode: CacheMode, eventId: string): string {
  return `cybond.run.${mode}.${eventId}`
}
