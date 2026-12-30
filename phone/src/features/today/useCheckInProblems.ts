import { useData } from '@/data/DataProvider'
import { UNREADABLE_TEXT } from '@/features/check-in-queue/left-text'
import { useCheckInQueue } from '@/features/check-in-queue/useCheckInQueue'

const STUCK =
  "A check-in hasn't been accepted for more than a day. It is still on this phone and still being tried."
const UNREADABLE = `${UNREADABLE_TEXT} by this version of the app, so they aren't sent. Look for an update of the app.`

/** What the person should know about check-ins that don't get through. */
export function useCheckInProblems(): readonly string[] {
  const { stuckCount, unreadableCount } = useCheckInQueue(useData().checkIns?.queue ?? null)
  return [...(stuckCount > 0 ? [STUCK] : []), ...(unreadableCount > 0 ? [UNREADABLE] : [])]
}
