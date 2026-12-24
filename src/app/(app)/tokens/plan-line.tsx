import * as React from 'react'
import { Suspense } from 'react'
import { planSchedule } from '@/server/plan-schedule'

interface PlanLineProps {
  readonly planName: string
  /** From the signed-in person's own row. */
  readonly customerId: string | null
  /** The viewer's IANA zone, or null when it is not known: then no date, which could be a day off. */
  readonly timeZone: string | null
}

function Line({ children }: { readonly children: string }): React.JSX.Element {
  return <p className="text-muted-foreground text-sm">{children}</p>
}

/** True for a plan that renews and for one that is set to end. */
function EitherWay({ planName }: Pick<PlanLineProps, 'planName'>): React.JSX.Element {
  return <Line>{`Your ${planName} plan adds tokens each time it renews.`}</Line>
}

interface PlanDatesProps extends PlanLineProps {
  readonly customerId: string
  readonly timeZone: string
}

export async function PlanDates({
  planName,
  customerId,
  timeZone,
}: PlanDatesProps): Promise<React.JSX.Element> {
  const schedule = await planSchedule(customerId)
  if (!schedule) return <EitherWay planName={planName} />
  const day = schedule.on.toLocaleDateString('en-US', { timeZone, month: 'long', day: 'numeric' })
  return (
    <Line>
      {schedule.next === 'tokens'
        ? `Next tokens arrive on ${day}.`
        : `Your ${planName} plan ends on ${day}. Tokens you have stay.`}
    </Line>
  )
}

/** What comes next for a paid plan. The page never waits for Stripe's answer. */
export function PlanLine({ planName, customerId, timeZone }: PlanLineProps): React.JSX.Element {
  const eitherWay = <EitherWay planName={planName} />
  if (customerId === null || timeZone === null) return eitherWay
  return (
    <Suspense fallback={eitherWay}>
      <PlanDates planName={planName} customerId={customerId} timeZone={timeZone} />
    </Suspense>
  )
}

const SWITCH_NOTE = "If you switch plans, the new plan's tokens arrive with your next renewal."

interface SwitchNoteProps {
  /** From the signed-in person's own row. */
  readonly customerId: string
}

export async function RenewingSwitchNote({
  customerId,
}: SwitchNoteProps): Promise<React.JSX.Element | null> {
  const schedule = await planSchedule(customerId)
  return schedule?.next === 'tokens' ? <Line>{SWITCH_NOTE}</Line> : null
}

/** Only for a plan known to renew: one that is set to end has no next renewal. */
export function SwitchNote({ customerId }: SwitchNoteProps): React.JSX.Element {
  return (
    <Suspense
      fallback={
        // Keeps the note's place, so its arrival moves no button below it. Only a plan
        // set to end, or no answer, lets that place close.
        <div aria-hidden="true" className="invisible">
          <Line>{SWITCH_NOTE}</Line>
        </div>
      }
    >
      <RenewingSwitchNote customerId={customerId} />
    </Suspense>
  )
}
