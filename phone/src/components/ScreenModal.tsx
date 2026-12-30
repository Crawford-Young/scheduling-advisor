import { useEffect, type ReactElement } from 'react'
import { Modal, type ModalProps } from 'react-native'
import { create } from 'zustand'

const useOpenModals = create<{ readonly count: number }>(() => ({ count: 0 }))

function add(change: number): void {
  useOpenModals.setState(({ count }) => ({ count: count + change }))
}

/**
 * A `Modal` that belongs to one screen. It is drawn over everything else in the app, so an `Overlay`
 * waits until it is closed (`useScreenModalOpen`): only then it can be seen, read out and answered.
 */
export function ScreenModal(props: ModalProps): ReactElement {
  useEffect(() => {
    add(1)
    return () => add(-1)
  }, [])

  return <Modal {...props} />
}

export function useScreenModalOpen(): boolean {
  return useOpenModals(({ count }) => count > 0)
}
