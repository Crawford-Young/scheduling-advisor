import type { ReactElement } from 'react'
import { useSession } from '@/data/session-store'
import { useWeek } from '@/data/useWeek'
import { TodayView } from './TodayView'

export function TodayScreen(): ReactElement {
  const demo = useSession((session) => session.mode === 'demo')
  return <TodayView week={useWeek()} demo={demo} />
}
