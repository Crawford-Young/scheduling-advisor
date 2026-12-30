import type { ReactElement, ReactNode } from 'react'
import { View } from 'react-native'
import { radii } from '@/theme/tokens'

export const LIFT_SHADOW = '0 4px 12px rgba(0, 0, 0, 0.35)'

export interface SignProps {
  readonly edge: 'top' | 'bottom'
  /** It says nothing that a screen reader doesn't say in another way. */
  readonly isHidden?: boolean
  /** One line of text. */
  readonly children: ReactNode
}

/** A few words that float over the calendar. They move nothing, and no touch notices them. */
export function Sign({ edge, isHidden = false, children }: SignProps): ReactElement {
  return (
    <View
      aria-hidden={isHidden}
      className={`absolute left-2 right-2 items-center ${edge === 'top' ? 'top-2' : 'bottom-4'}`}
      style={{ pointerEvents: 'none' }}
    >
      <View
        className="border border-border bg-surface-raised px-3 py-1.5"
        style={{ borderRadius: radii.lg, boxShadow: LIFT_SHADOW }}
      >
        {children}
      </View>
    </View>
  )
}
