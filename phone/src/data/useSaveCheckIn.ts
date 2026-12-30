import { useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'

import { showAnswered } from './check-in-changes'
import type { SaveCheckIn } from './check-in-sync'
import { useData } from './DataProvider'

export type { SaveCheckIn, SaveResult } from './check-in-sync'

/** The one way a check-in leaves a screen: through the queue, or straight to the demo. */
export function useSaveCheckIn(): SaveCheckIn {
  const { mode, source, checkIns } = useData()
  const client = useQueryClient()

  return useCallback(
    async (eventId, request) => {
      if (checkIns !== null) return checkIns.save(eventId, request)

      const answer = await source.saveCheckIn(eventId, request)
      if (!answer.ok) {
        if (answer.error.kind !== 'refused') return { ok: false, why: 'not_kept' }
        await showAnswered(client, mode, [])
        return { ok: false, why: 'refused', code: answer.error.code, isShown: false }
      }
      const { outcome, checkIn } = answer.data
      await showAnswered(client, mode, [{ eventId, checkIn }])
      return outcome === 'kept_newer'
        ? { ok: true, delivery: 'sent', keptNewer: checkIn }
        : { ok: true, delivery: 'sent' }
    },
    [checkIns, client, mode, source],
  )
}
