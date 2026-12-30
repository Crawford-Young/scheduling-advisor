import { everyChange } from '@/lib/check-in-merge'
import type { CheckInResults } from '@/lib/schemas/session-plan'
import { saveCheckInChanges } from '@/server/actions/check-ins'

interface WholeCheckIn {
  readonly eventId: string
  readonly routeId: string
  readonly results: CheckInResults
}

/** The session page's save of a check-in on which the person set every field. */
export function saveWholeCheckIn(answer: WholeCheckIn): ReturnType<typeof saveCheckInChanges> {
  const changed = everyChange(answer.results)
  return saveCheckInChanges({ ...answer, routeChanged: true, changed })
}
