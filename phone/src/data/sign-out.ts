/**
 * What a sign-out asks first. It sends the check-ins that wait, and when some are left that the
 * sign-out would lose, the person decides about them.
 */
import type { CheckInList, CheckInQueue } from '@/features/check-in-queue/check-in-queue'

/** `leave`: sign out and delete them. */
export type SignOutAnswer = 'again' | 'leave' | 'stay'

export interface SignOutQuestion {
  /**
   * `trying`: they are being sent once more, and `leave` and `stay` still count. `not_sent`: that
   * did not get all of them out. `not_deleted`: the phone could not delete them, and the next
   * `leave` signs out with them still on it.
   */
  readonly status: 'asked' | 'trying' | 'not_sent' | 'not_deleted'
  /** Only the first one counts. */
  readonly answer: (answer: SignOutAnswer) => void
}

export interface SignOutCheck {
  readonly queue: CheckInQueue
  /** Whether the sign-in to be left still lasts. */
  readonly isCurrent: () => boolean
  /** Null once there is nothing to answer any more. */
  readonly show: (question: SignOutQuestion | null) => void
}

/** One try to send can take several requests, each with its own limit. Nobody waits for them all. */
const LONGEST_WAIT_MS = 10_000

/** A refused yes or no is not worth a question: it takes one tap to give again. */
const nothingLeft = ({ loaded, waiting, refused, unreadable }: CheckInList): boolean =>
  loaded &&
  waiting.length === 0 &&
  unreadable.length === 0 &&
  refused.every(({ checkIn }) => checkIn.kind === 'day')

/** Whether the person may be signed out now. */
export async function agreeToSignOut({ queue, isCurrent, show }: SignOutCheck): Promise<boolean> {
  type Step = SignOutAnswer | 'tried'
  let goOn: (step: Step) => void = () => undefined

  /** The sending goes on after the wait, and the question closes when it gets everything out. */
  const tried = (): Promise<Step> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        resolve('tried')
      }
      const timer = setTimeout(done, LONGEST_WAIT_MS)
      queue.flush({ retryNow: true }).then(done, done)
    })

  function ask(status: SignOutQuestion['status']): Promise<Step> {
    return new Promise((resolve) => {
      if (!isCurrent()) return resolve('stay')
      // They can be gone since the last look, and nothing would close the question then.
      if (nothingLeft(queue.list())) return resolve('tried')
      goOn = resolve
      show({ status, answer: resolve })
      if (status === 'trying') void tried().then(resolve)
    })
  }

  const deleted = (): Promise<boolean> =>
    queue.clear().then(
      () => true,
      () => false,
    )

  const stopListening = queue.subscribe(() => {
    if (nothingLeft(queue.list())) goOn('tried')
  })
  try {
    let status: SignOutQuestion['status'] = 'asked'
    let step = await tried()
    while (step !== 'stay' && isCurrent()) {
      if (step === 'leave') {
        if ((await deleted()) || status === 'not_deleted') return true
        status = 'not_deleted'
      } else if (nothingLeft(queue.list())) {
        // Else the next person is asked about the refused ones.
        await deleted()
        return true
      } else if (step === 'again') {
        step = await ask('trying')
        status = 'not_sent'
        continue
      }
      step = await ask(status)
    }
    return false
  } finally {
    stopListening()
    show(null)
  }
}
