import type { ReactElement } from 'react'
import { Pressable, Text, View } from 'react-native'
import { router } from 'expo-router'
import { CyFace } from '@/components/CyFace'

const FACE_SIZE = 48

export interface CyLineProps {
  readonly line: string
}

/** One sentence or two about the day, beside Cy's picture. A tap opens the chat. */
export function CyLine({ line }: CyLineProps): ReactElement {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={line}
      accessibilityHint="Opens the chat with Cy"
      onPress={() => router.navigate('/cy')}
      className="flex-row items-center gap-2.5 px-4 pt-0.5 active:opacity-80"
    >
      <CyFace size={FACE_SIZE} />
      <View className="shrink rounded-lg bg-surface-raised px-3 py-2.5">
        <Text className="font-sans text-sm text-foreground">{line}</Text>
      </View>
    </Pressable>
  )
}
