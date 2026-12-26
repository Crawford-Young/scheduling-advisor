import * as React from 'react'
import {
  cardSaveState,
  dropReadFailure,
  dropSaved,
  subscribeToCardSaveStates,
  UNSAVED,
  updateCardSaveState,
  type CardSaveState,
} from '@/lib/chat/card-saves-state'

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

interface CardSaveHandle {
  readonly save: CardSaveState
  readonly update: (change: CardSaveState) => void
  readonly elsewhere: boolean
}

/**
 * A card's save state, shared by every drawing of the card under `key`, so one
 * drawn again follows a save an earlier one started. With no key it is this
 * drawing's own. `elsewhere` is true until this drawing makes a press of its own.
 */
export function useCardSaveState(
  key: string | undefined,
  { keepSaved = true }: { readonly keepSaved?: boolean } = {},
): CardSaveHandle {
  const [own, setOwn] = React.useState<CardSaveState>(UNSAVED)
  const [pressed, setPressed] = React.useState(false)
  React.useState(() => {
    if (key === undefined) return
    dropReadFailure(key)
    if (!keepSaved) dropSaved(key)
  })
  const shared = React.useSyncExternalStore(
    subscribeToCardSaveStates,
    () => (key === undefined ? UNSAVED : cardSaveState(key)),
    () => UNSAVED,
  )
  const update = React.useCallback(
    (change: CardSaveState): void => {
      if (change.saving) setPressed(true)
      if (key === undefined) setOwn((now) => ({ ...now, ...change }))
      else updateCardSaveState(key, change)
    },
    [key],
  )
  const save = key === undefined ? own : shared
  const { failure } = save
  React.useEffect(() => {
    if (key === undefined || failure === undefined || failure.seen) return
    updateCardSaveState(key, { failure: { ...failure, seen: true } })
  }, [key, failure])
  return { save, update, elsewhere: !pressed }
}
