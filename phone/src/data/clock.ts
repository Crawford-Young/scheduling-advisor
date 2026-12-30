import { useEffect, useState } from 'react'
import { AppState } from 'react-native'

const MINUTE_MS = 60_000

export interface Clock {
  readonly nowMs: number
  /** The zone the phone is set to. */
  readonly timeZone: string
}

export function readClock(): Clock {
  return { nowMs: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
}

/** Whether the phone writes times on a 24 hour clock; false when it doesn't say. */
export function phoneUses24h(): boolean {
  const { hourCycle } = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions()
  return hourCycle === 'h23' || hourCycle === 'h24'
}

/** The time and the zone, read again as each minute turns and when the app comes back. */
export function useClock(): Clock {
  const [clock, setClock] = useState(readClock)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const waitForMinute = (): void => {
      timer = setTimeout(read, MINUTE_MS - (Date.now() % MINUTE_MS))
    }
    const read = (): void => {
      clearTimeout(timer)
      setClock(readClock())
      waitForMinute()
    }
    waitForMinute()
    // Timers stand still while the app is away.
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'active') read()
    })
    return () => {
      clearTimeout(timer)
      app.remove()
    }
  }, [])

  return clock
}
