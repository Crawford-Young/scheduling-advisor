'use client'
import * as React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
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
  const pathname = usePathname()
  const searchParams = useSearchParams()
  // Once closed, `edit` leaves the URL: the link then changes the URL again
  // and mounts this fresh, so following it a second time reopens it (#617).
  const onEditClosed = (): void => {
    const next = new URLSearchParams(searchParams.toString())
    next.delete('edit')
    const query = next.toString()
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
