import { useEffect, type ReactElement } from 'react'
import { Modal, type ModalProps } from 'react-native'
import { create } from 'zustand'

const useOpenModals = create<{ readonly count: number }>(() => ({ count: 0 }))

function add(change: number): void {
  useOpenModals.setState(({ count }) => ({ count: count + change }))
}

/**
 * A `Modal` that belongs to one screen. An iPhone shows only one `Modal` at a time, so those that
 * come up over any screen by themselves wait until it is closed (`useScreenModalOpen`).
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
