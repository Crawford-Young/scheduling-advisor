'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { useSeriesActions, type SeriesActionsRow } from '@/components/habits/use-row-actions'

export interface EditSeriesDeepLinkProps {
  /** The series `?edit=` names, already checked to be the viewer's own. */
  readonly series: SeriesActionsRow
  readonly use24h: boolean
  readonly shareDetailsByDefault: boolean
}

/**
 * The `/events?edit=<seriesId>` deep link (global search, old `/habits` and
 * `/activities` links): the series' edit dialog, open on arrival. It stands
 * apart from the table, so it works whatever page, search or filter the
 * table shows.
 */
export function EditSeriesDeepLink({
  series,
  use24h,
  shareDetailsByDefault,
}: EditSeriesDeepLinkProps): React.JSX.Element {
  const router = useRouter()
  const done = React.useRef(false)
  // Reset in the effect body, set in cleanup: StrictMode's mount, cleanup,
  // mount cycle leaves it live, while a real unmount silences late closes.
  React.useEffect(() => {
    done.current = false
    return () => {
      done.current = true
    }
  }, [])
  // Once closed, `edit` leaves the URL: the link then changes the URL again
  // and mounts this fresh, so following it a second time reopens it (#617).
  // Fires once per mount, never after unmount, and reads the location at call
  // time: a save resolving late must not pull the user back from where they
  // went, and a `q` they changed while the dialog was open is kept.
  const onEditClosed = (): void => {
    if (done.current) return
    done.current = true
    const next = new URLSearchParams(window.location.search)
    next.delete('edit')
    const query = next.toString()
    const { pathname } = window.location
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
  }
  const { dialogs } = useSeriesActions({
    series,
    use24h,
    shareDetailsByDefault,
    initialEditOpen: true,
    onEditClosed,
  })
  return <>{dialogs}</>
}
