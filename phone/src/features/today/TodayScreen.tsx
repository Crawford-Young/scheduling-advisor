import type { ReactElement } from 'react'
import { useSession } from '@/data/session-store'
import { useWaitingEvents } from '@/data/useWaitingCheckIns'
import { useWeek } from '@/data/useWeek'
import { EarlierCheckIns } from './EarlierCheckIns'
import { TodayView } from './TodayView'
import { useCheckInProblems } from './useCheckInProblems'

export function TodayScreen(): ReactElement {
  const demo = useSession((session) => session.mode === 'demo')
  const waiting = useWaitingEvents()
  const problems = useCheckInProblems()

  return (
    <TodayView
      week={useWeek()}
      demo={demo}
      waiting={waiting}
      problems={problems}
      first={<EarlierCheckIns />}
    />
  )
}
