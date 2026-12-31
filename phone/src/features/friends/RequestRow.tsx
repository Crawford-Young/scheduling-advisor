import type { ReactElement } from 'react'
import { View } from 'react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { useRequestSend, type Answer } from '@/data/friends'
import { nameOf } from '@/pure/friends'
import type { FriendRequest } from '@/pure/types'
import { NOT_SENT } from './Frame'
import { Person } from './Person'

export interface RequestRowProps {
  readonly request: FriendRequest
  readonly onAnswer: (request: FriendRequest, answer: Answer) => void
}

const LABELS = { accept: 'Accept', decline: 'Decline' } as const

/** A request to answer. What did not go through is said here, and can be sent again as it was. */
export function RequestRow({ request, onAnswer }: RequestRowProps): ReactElement {
  const sent = useRequestSend(request.friendshipId)
  const isRunning = sent !== null && sent.failure === null

  function answerButton(answer: Answer): ReactElement {
    const isThis = sent?.answer === answer
    return (
      <Button
        label={isThis && !isRunning ? 'Try again' : LABELS[answer]}
        about={nameOf(request)}
        look={answer === 'accept' ? 'solid' : 'outline'}
        busy={isThis && isRunning}
        disabled={isRunning}
        className="grow basis-32"
        onPress={() => onAnswer(request, answer)}
      />
    )
  }

  return (
    <View className="gap-3 border-b border-border px-4 py-3">
      <Person person={request} />
      {sent?.failure ? (
        <Announced
          text={NOT_SENT[sent.failure]}
          className="font-sans text-sm leading-5 text-foreground"
        />
      ) : null}
      <View className="flex-row flex-wrap gap-3">
        {answerButton('accept')}
        {answerButton('decline')}
      </View>
    </View>
  )
}
