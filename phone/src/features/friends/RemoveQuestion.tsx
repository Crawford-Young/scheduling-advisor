import { useState, type ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { Title } from '@/components/Overlay'
import { useNotAtOnce } from '@/components/useNotAtOnce'
import type { FriendWriteResult } from '@/data/friends'
import { Sheet } from '@/features/calendar/Sheet'
import { NOT_SENT } from './Frame'

export interface RemoveQuestionProps {
  readonly name: string
  readonly remove: () => Promise<FriendWriteResult>
  readonly onRemoved: () => void
  readonly onClose: () => void
}

/** Asks before a friend is removed. It stays up until the answer is there. */
export function RemoveQuestion(props: RemoveQuestionProps): ReactElement {
  const { name, remove, onRemoved, onClose } = props
  const [state, setState] = useState<'asking' | 'running' | keyof typeof NOT_SENT>('asking')
  const isRunning = state === 'running'
  const hasFailed = state === 'offline' || state === 'failed'

  const send = useNotAtOnce(() => {
    setState('running')
    void remove().then((result) => {
      if (result === 'offline' || result === 'failed') setState(result)
      else onRemoved()
    })
  })
  const close = (): void => {
    if (!isRunning) onClose()
  }

  return (
    <Sheet onClose={close}>
      <View className="gap-3 pb-4 pt-1">
        <Title className="font-sans-bold text-xl leading-7 text-foreground">
          {`Remove ${name}?`}
        </Title>
        <Text className="font-sans text-base leading-6 text-foreground">
          {"Neither of you will see what the other shares with friends. They aren't told."}
        </Text>
        {hasFailed ? (
          <Announced
            text={NOT_SENT[state]}
            className="font-sans text-base leading-6 text-foreground"
          />
        ) : null}
        <Button
          label={hasFailed ? 'Try again' : 'Remove'}
          look="danger"
          size="large"
          busy={isRunning}
          onPress={send}
        />
        <Button label="Cancel" look="outline" size="large" disabled={isRunning} onPress={onClose} />
      </View>
    </Sheet>
  )
}
