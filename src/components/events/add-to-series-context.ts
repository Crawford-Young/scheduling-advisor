'use client'
import * as React from 'react'

/** "Add to series" as the rows of the Events list see it (cybond-specs#46). */
export interface AddToSeriesValue {
  /** The ids of the one-offs that can be added to a series. */
  readonly addable: ReadonlySet<string>
  /** Opens the dialog: for the event with this id, or for the person to pick events when null. */
  readonly openAdd: (eventId: string | null) => void
}

export const AddToSeriesContext = React.createContext<AddToSeriesValue | null>(null)

/** Null outside `AddToSeriesProvider`: nothing is offered there. */
export function useAddToSeries(): AddToSeriesValue | null {
  return React.use(AddToSeriesContext)
}
