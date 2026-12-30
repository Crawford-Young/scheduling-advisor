import type { ReactElement } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { Overlay, Title } from '@/components/Overlay'
import { useScreenModalOpen } from '@/components/ScreenModal'
import { useNotAtOnce } from '@/components/useNotAtOnce'
import { useSession } from '@/data/session-store'
import type { SignOutQuestion } from '@/data/sign-out'
import type { CheckInQueue } from './check-in-queue'
import { UNREADABLE_TEXT, waitingText } from './left-text'
import { useCheckInQueue, type CheckInQueueView } from './useCheckInQueue'

const EDGE = 24

const HOW_IT_WENT = {
  trying: 'Sending what waits.',
  not_sent: 'Tried again. This is still left.',
  not_deleted: 'They could not be deleted. If you sign out anyway, they stay on this phone.',
} as const

function linesOf({
  loaded,
  waitingCount,
  refused,
  unreadableCount,
}: CheckInQueueView): readonly string[] {
  // A refused yes or no goes without a question.
  const sessions = refused.filter(({ checkIn }) => checkIn.kind === 'session').length
  return [
    ...(loaded ? [] : ["The list of check-ins that wait can't be read just now."]),
    ...(waitingCount > 0 ? [`${waitingText(waitingCount)}.`] : []),
    ...(sessions === 1 ? ['1 session check-in was not accepted.'] : []),
    ...(sessions > 1 ? [`${sessions} session check-ins were not accepted.`] : []),
    ...(unreadableCount > 0 ? [`${UNREADABLE_TEXT}.`] : []),
  ]
}

interface QuestionProps extends SignOutQuestion {
  readonly queue: CheckInQueue
}

function Question({ queue, status, answer }: QuestionProps): ReactElement {
  const insets = useSafeAreaInsets()
  const view = useCheckInQueue(queue)
  // It can come up under a tap that was meant for the screen below.
  const leave = useNotAtOnce(() => answer('leave'))
  const trying = status === 'trying'
  const undeleted = status === 'not_deleted'
  // A refused one or an unreadable piece is never sent again.
  const canSend = view.waitingCount > 0 || !view.loaded

  return (
    <ScrollView
      className="flex-1 bg-background/80"
      contentContainerClassName="grow justify-center px-6"
      contentContainerStyle={{ paddingTop: insets.top + EDGE, paddingBottom: insets.bottom + EDGE }}
    >
      <View className="gap-3 rounded-xl border border-border bg-surface p-5">
        <Title className="font-sans-semibold text-lg text-foreground">
          {`Some check-ins ${view.loaded ? 'are only' : 'may be only'} on this phone`}
        </Title>
        {linesOf(view).map((line) => (
          <Text key={line} className="font-sans text-base text-foreground">
            {line}
          </Text>
        ))}
        {undeleted ? null : (
          <Text className="font-sans text-base text-muted-foreground">
            If you delete them, they are gone for good.
          </Text>
        )}
        {status === 'asked' ? null : (
          <Announced text={HOW_IT_WENT[status]} className="font-sans text-base text-foreground" />
        )}
        <View className="gap-2.5 pt-2">
          {canSend ? (
            <Button
              size="large"
              label={trying ? 'Sending…' : 'Try again'}
              busy={trying}
              onPress={() => answer('again')}
            />
          ) : null}
          <Button
            size="large"
            look="outline"
            label={undeleted ? 'Sign out anyway' : 'Sign out and delete them'}
            onPress={leave}
          />
          <Button
            size="large"
            look="outline"
            label="Stay signed in"
            onPress={() => answer('stay')}
          />
        </View>
      </View>
    </ScrollView>
  )
}

export interface SignOutDialogProps {
  readonly queue: CheckInQueue
}

/**
 * What becomes of the check-ins a sign-out would lose. Over every screen, because it can come late,
 * but not while a screen's own `Modal` is open: it would lie under that.
 */
export function SignOutDialog({ queue }: SignOutDialogProps): ReactElement | null {
  const question = useSession((session) => session.signOutQuestion)
  const covered = useScreenModalOpen()
  if (question === null || covered) return null

  return (
    <Overlay onBack={() => question.answer('stay')}>
      <Question queue={queue} {...question} />
    </Overlay>
  )
}
