import * as React from 'react'
import { Suspense } from 'react'
import { planSchedule } from '@/server/plan-schedule'

interface PlanLineProps {
  readonly planName: string
  /** From the signed-in person's own row. */
  readonly customerId: string | null
  /** The viewer's IANA zone (`getViewerTimeZone`). */
  readonly timeZone: string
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
  if (customerId === null) return eitherWay
  return (
    <Suspense fallback={eitherWay}>
      <PlanDates planName={planName} customerId={customerId} timeZone={timeZone} />
    </Suspense>
  )
}
