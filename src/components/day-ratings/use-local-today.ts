import * as React from 'react'
import { daysBefore, shiftDate } from '@/lib/day-rating'

// #268: "Your days" is drawn for the server's today (the viewer's `tz` cookie
// zone). A page left open past midnight would keep treating the day that has
// just left the edit window as editable, so the page counts the local
// midnights the browser sees pass and moves the server's today on by that
// many, until a refresh brings a new one. Only the count is the browser's: its
// own date may be in another zone than the cookie's.

const PAD = 2

/** The browser's local date, `YYYY-MM-DD`. */
function browserDate(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(PAD, '0')
  const day = String(now.getDate()).padStart(PAD, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/** The browser's date when the server's `today` arrived. */
interface Start {
  readonly today: string
  readonly browser: string
  readonly read: unknown
}

/**
 * `today` (the server's local date) moved on by the local midnights passed
 * since it arrived: checked at each midnight and whenever the tab shows again,
 * as a sleeping device runs no timers. It never goes back, except to a new
 * `read` of the page (any value that differs per read): the server has then said
 * again which day it is.
 */
export function useLocalToday(today: string, read?: unknown): string {
  const [start, setStart] = React.useState<Start>(() => ({ today, browser: browserDate(), read }))
  const [browser, setBrowser] = React.useState(start.browser)
  let from = start
  if (from.today !== today || from.read !== read) {
    from = { today, browser: browserDate(), read }
    setStart(from)
    setBrowser(from.browser)
  }
  React.useEffect(() => {
    const check = (): void => setBrowser(browserDate())
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = (): void => {
      const midnight = new Date()
      midnight.setHours(24, 0, 0, 0)
      timer = setTimeout(() => {
        check()
        arm()
      }, midnight.getTime() - Date.now())
    }
    arm()
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') check()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])
  return shiftDate(today, Math.max(0, daysBefore(from.browser, browser)))
}
