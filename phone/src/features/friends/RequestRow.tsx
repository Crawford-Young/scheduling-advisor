import { useState, type ReactElement } from 'react'
import { View } from 'react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import type { FriendWriteResult } from '@/data/friends'
import { nameOf } from '@/pure/friends'
import type { FriendRequest } from '@/pure/types'
import { NOT_SENT } from './Frame'
import { Person } from './Person'

export type Answer = 'accept' | 'decline'

export interface RequestRowProps {
  readonly request: FriendRequest
  /** Null when the press was not meant for this row. */
  readonly onAnswer: (request: FriendRequest, answer: Answer) => Promise<FriendWriteResult> | null
}

interface Sent {
  readonly answer: Answer
  /** Null while it runs. */
  readonly failure: keyof typeof NOT_SENT | null
}

const LABELS = { accept: 'Accept', decline: 'Decline' } as const

/** A request to answer. What did not go through is said here, and can be sent again as it was. */
export function RequestRow({ request, onAnswer }: RequestRowProps): ReactElement {
  const [sent, setSent] = useState<Sent | null>(null)
  const isRunning = sent !== null && sent.failure === null

  function press(answer: Answer): void {
    const running = onAnswer(request, answer)
    if (running === null) return
    setSent({ answer, failure: null })
    void running.then((result) => {
      const isDone = result === 'done' || result === 'gone'
      setSent(isDone ? null : { answer, failure: result })
    })
  }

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
        onPress={() => press(answer)}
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
