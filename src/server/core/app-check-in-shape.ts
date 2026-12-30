import type { ApiCheckIn } from '@/lib/api-v1/contract'
import { readWholeEventCheckIn, sessionAnswer } from '@/lib/day-check-in'
import { reportMessage } from '@/lib/report-error'
import { checkInResultsSchema } from '@/lib/schemas/session-plan'
import type { CheckInRow } from '@/server/core/read-rows'

// A stored check-in as `/api/v1` answers it (docs/agents/api-v1.md): the one
// place its row becomes the contract's shape, for the reads and the save.

/**
 * The check-in a row holds, or null when its stored results no longer read
 * (reported, by the row's id only). A row with a route is a session check-in;
 * one without is the day check-in's yes or no.
 */
export function toApiCheckIn(row: CheckInRow): ApiCheckIn | null {
  const checkedInAt = row.updatedAt.toISOString()
  const results = checkInResultsSchema.safeParse(row.results)
  if (results.success && row.routeId !== null) {
    return {
      kind: 'session',
      answer: sessionAnswer(results.data),
      routeId: row.routeId,
      results: results.data,
      checkedInAt,
    }
  }
  const whole = results.success ? readWholeEventCheckIn(null, results.data) : null
  if (whole === null) {
    reportMessage(`Invalid check-in results on check-in ${row.id}`)
    return null
  }
  return {
    kind: 'day',
    answer: whole.answer,
    note: whole.note === '' ? null : whole.note,
    checkedInAt,
  }
}

/**
 * What a save answers for a stored check-in that `toApiCheckIn` cannot read and
 * that it must keep: its kind and moment, the yes or no its event's status
 * stands for, and nothing of what no longer reads.
 */
export function unreadableCheckIn(row: CheckInRow, status: 'pending' | 'completed'): ApiCheckIn {
  const answer = status === 'completed' ? 'did' : 'didnt'
  const checkedInAt = row.updatedAt.toISOString()
  return row.routeId === null
    ? { kind: 'day', answer, note: null, checkedInAt }
    : { kind: 'session', answer, routeId: row.routeId, results: [], checkedInAt }
}
