'use client'
import * as React from 'react'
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
  const { dialogs } = useSeriesActions({
    series,
    use24h,
    shareDetailsByDefault,
    initialEditOpen: true,
  })
  return <>{dialogs}</>
}
