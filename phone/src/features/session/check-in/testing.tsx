/** For tests only: a made-up plan, and a screen with the phone's edges around it. */
import type { ReactElement } from 'react'
import { render } from '@testing-library/react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import type { PlanItem } from '@/pure/types'

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
}

export function inScreen(screen: ReactElement): ReactElement {
  return <SafeAreaProvider initialMetrics={METRICS}>{screen}</SafeAreaProvider>
}

export async function renderScreen(screen: ReactElement): Promise<void> {
  await render(inScreen(screen))
}

export const TAP_MS = Date.UTC(2027, 0, 5, 18, 30, 0, 7)
export const TAP = '2027-01-05T18:30:00.007Z'

export const SQUAT: PlanItem = {
  id: 'squat',
  name: 'Squat',
  dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 10, restSec: 60, weight: '10 kg' },
  cues: [],
}
export const PLANK: PlanItem = {
  id: 'plank',
  name: 'Side plank',
  dose: { kind: 'hold', holds: 2, holdSec: 20, perSide: true },
  cues: [],
}
export const WALK: PlanItem = {
  id: 'walk',
  name: 'Brisk walk',
  dose: { kind: 'duration', minutes: 5 },
  cues: [],
}
export const STEPS: PlanItem = {
  id: 'steps',
  name: 'Step ups',
  dose: { kind: 'intervals', rounds: 6, workSec: 30, restSec: 30 },
  cues: [],
}
