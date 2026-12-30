import { useQueryClient } from '@tanstack/react-query'
import { useState, type ReactElement } from 'react'
import { Modal } from 'react-native'
import { useScreenModalOpen } from '@/components/ScreenModal'
import { loadedEvent } from '@/data/check-in-changes'
import { useData } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { useEvent } from '@/data/useEvent'
import type { RefusedCheckIn } from '@/features/check-in-queue/check-in-queue'
import { useCheckInQueue } from '@/features/check-in-queue/useCheckInQueue'
import type { PlanItem } from '@/pure/types'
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
  // As it was when this came up: the event is loaded again, maybe with another plan, or is gone.
  const [first] = useState(() => loadedEvent(client, mode, eventId))
  const isWhole = first !== undefined && 'plan' in first
  const event = !isWhole && state.status === 'ready' ? state.event : first
  let items: readonly PlanItem[] = []
  if (checkIn.kind === 'session' && event !== undefined && 'plan' in event) {
    items = event.plan?.routes.find(({ id }) => id === checkIn.routeId)?.items ?? []
  }

  return (
    <CheckInRefused
      title={event?.title}
      code={code}
      request={checkIn}
      items={items}
      onClose={onClose}
    />
  )
}

/**
 * Over whatever screen the person is on: the check-ins the server didn't take, one at a time. Not
 * during a sign-out, whose question is a `Modal` too, nor over a screen's own: an iPhone shows
 * only one.
 */
export function RefusedCheckIns(): ReactElement | null {
  const { checkIns, ready } = useData()
  const { refused, dismiss } = useCheckInQueue(checkIns?.queue ?? null)
  const signingOut = useSession((session) => session.signingOut)
  const covered = useScreenModalOpen()
  const [refusal] = refused
  if (refusal === undefined || !ready || signingOut || covered) return null
  const close = (): void => void dismiss(refusal)

  return (
    <Modal testID="refused" animationType="fade" onRequestClose={close}>
      <Refused
        key={`${refusal.eventId} ${refusal.checkIn.checkedInAt}`}
        refusal={refusal}
        onClose={close}
      />
    </Modal>
  )
}
