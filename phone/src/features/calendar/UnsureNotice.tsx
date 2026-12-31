import type { ReactElement } from 'react'
import { View } from 'react-native'
import { Button } from '@/components/Button'
import { Notice } from '@/components/StaleNotice'
import type { UnsureMove } from './useMove'

/** That nobody knows yet whether an event was moved. */
export function UnsureNotice({ title, isChecking, onCheck }: UnsureMove): ReactElement {
  return (
    <View className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
      <View className="shrink">
        <Notice text={`It isn’t known yet whether the move of “${title}” was saved.`} />
      </View>
      <Button label="Check again" look="outline" busy={isChecking} onPress={onCheck} />
    </View>
  )
}
