import * as React from 'react'

/**
 * Takes a card's save as it starts, so the surface can hold a Retry until it
 * has answered: the server's check for changes already made reads saved rows.
 */
export type TrackSave = (save: Promise<void>) => void

const untracked: TrackSave = () => {}

export const CardSavesContext = React.createContext<TrackSave>(untracked)

/** A card's save, wrapped so the surface knows of it from the press to the answer. */
export function useTrackedSave(save: () => Promise<void>): () => void {
  const track = React.useContext(CardSavesContext)
  return () => track(save())
}
