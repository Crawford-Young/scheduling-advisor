import { useQueryClient } from '@tanstack/react-query'
import { useState, type ReactElement } from 'react'
import { Overlay } from '@/components/Overlay'
import { useScreenModalOpen } from '@/components/ScreenModal'
import { useNotAtOnce } from '@/components/useNotAtOnce'
import { loadedEvent } from '@/data/check-in-changes'
import { useData } from '@/data/DataProvider'
import { eventKey } from '@/data/queries'
import { useSession } from '@/data/session-store'
import { useEvent } from '@/data/useEvent'
import type { RefusedCheckIn } from '@/features/check-in-queue/check-in-queue'
import { useCheckInQueue } from '@/features/check-in-queue/useCheckInQueue'
import type { EventDetail, PlanItem } from '@/pure/types'
import { CheckInRefused } from './CheckInRefused'

interface RefusedProps {
  readonly refusal: RefusedCheckIn
  readonly onClose: () => void
}

function Refused({ refusal, onClose }: RefusedProps): ReactElement {
  const { eventId, checkIn, code } = refusal
  const { mode } = useData()
  const client = useQueryClient()
  const state = useEvent(eventId)
  const closeOnBack = useNotAtOnce(onClose)
  // As it was when this came up: the event is loaded again, maybe with another plan, or is gone.
  // Only the event on its own has a plan, however old it is.
  const [first] = useState(
    () =>
      client.getQueryData<EventDetail>(eventKey(mode, eventId)) ??
      loadedEvent(client, mode, eventId),
  )
  const isWhole = first !== undefined && 'plan' in first
  const event = !isWhole && state.status === 'ready' ? state.event : first
  let items: readonly PlanItem[] = []
  if (checkIn.kind === 'session' && event !== undefined && 'plan' in event) {
    items = event.plan?.routes.find(({ id }) => id === checkIn.routeId)?.items ?? []
  }

  return (
    <Overlay onBack={closeOnBack}>
      <CheckInRefused
        title={event?.title}
        code={code}
        request={checkIn}
        items={items}
        onClose={onClose}
      />
    </Overlay>
  )
}

/**
 * Over whatever screen the person is on: the check-ins the server didn't take, one at a time. Not
 * during a sign-out, which asks its own question about them, nor while a screen's own `Modal` is
 * open: it would lie under that.
 */
export function RefusedCheckIns(): ReactElement | null {
  const { checkIns, ready } = useData()
  const { refused, dismiss } = useCheckInQueue(checkIns?.queue ?? null)
  const signingOut = useSession((session) => session.signingOut)
  const covered = useScreenModalOpen()
  const [refusal] = refused
  if (refusal === undefined || !ready || signingOut || covered) return null

  return (
    <Refused
      // Each one comes up anew: its title is read, and it doesn't close at once.
      key={`${refusal.eventId} ${refusal.checkIn.checkedInAt}`}
      refusal={refusal}
      onClose={() => void dismiss(refusal)}
    />
  )
}
