import type { ReactElement } from 'react'
import { useData } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { useHabits } from '@/data/useHabits'
import { HabitsScreen } from './HabitsScreen'

export function HabitsTab(): ReactElement {
  const demo = useSession((session) => session.mode === 'demo')
  const { today, nowMs, timeZone } = useData()
  return (
    <HabitsScreen {...useHabits()} today={today} nowMs={nowMs} timeZone={timeZone} demo={demo} />
  )
}
