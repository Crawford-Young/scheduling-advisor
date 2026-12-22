import * as React from 'react'
import { ViewTransition } from 'react'
import type { Metadata } from 'next'
import { redirectToLoginAt } from '@/server/login-redirect'
import { auth } from '@/auth'
import { DayCheckIn, type DayCheckInProps } from '@/components/reflections/day-check-in'
import { BackLink } from '@/components/layout/back-link'
import { ScrollToHash } from '@/components/common/scroll-to-hash'
import { getDayReflection } from '@/server/queries/day-reflection'
import { getCheckInMeasures } from '@/server/queries/goals'
import { getYourDays } from '@/server/queries/day-ratings'
import { YourDays } from '@/components/day-ratings/your-days'
import { getTokenBalance } from '@/server/queries/tokens'
import { answerableEvents, type DayReflection } from '@/lib/day-check-in'
import { checkInMeasureFields } from '@/lib/goals/check-in-measures'
import { backTargetFor } from '@/lib/back-link'
import { logger } from '@/lib/logger'
import { StaggerReveal } from '@/lib/ui'

export const metadata: Metadata = { title: 'Daily check-in | Cybond' }

// The chat route refuses a run below one credit, so the Cy hand-off needs one.
const MIN_CHAT_CREDITS = 1

/** Whether to offer the Cy hand-off; a failed balance read hides it. */
async function canTalkToCy(userId: string): Promise<boolean> {
  try {
    return (await getTokenBalance(userId)) >= MIN_CHAT_CREDITS
  } catch (error) {
    logger.error({ error }, 'check-in balance read failed')
    return false
  }
}

type MeasureFields = NonNullable<DayCheckInProps['measureFields']>

/**
 * The goal values each answerable row of the day asks for (cybond-specs#39);
 * session rows are answered on their session page. A failed read shows the
 * check-in without them.
 */
async function dayMeasureFields(reflection: DayReflection): Promise<MeasureFields> {
  try {
    const { prefs, byEvent } = await getCheckInMeasures(
      answerableEvents(reflection).map((e) => e.id),
    )
    return Object.fromEntries(
      Object.entries(byEvent).map(([id, prompts]) => [id, checkInMeasureFields(prompts, prefs)]),
    )
  } catch (error) {
    logger.error({ error }, 'check-in goal values read failed')
    return {}
  }
}

interface CheckInPageProps {
  readonly searchParams: Promise<{ from?: string | string[] }>
}

/**
 * The daily check-in (cybond-specs#29), its own page since #804: today's
 * events to answer, the day's rating and its note, then "Your days", the past
 * ratings (cybond-specs#34). The sidebar and Me reach it, and the calendar's
 * evening card; a back link shows only when a link said where it came from
 * (`?from=`).
 */
export default async function CheckInPage({
  searchParams,
}: CheckInPageProps): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/check-in')

  const [{ from }, reflection, yourDays, offerCy] = await Promise.all([
    searchParams,
    getDayReflection(),
    getYourDays(),
    canTalkToCy(session.user.id),
  ])
  // Both are null only when signed out.
  if (reflection === null || yourDays === null) redirectToLoginAt('/check-in')
  const measureFields = await dayMeasureFields(reflection)
  const back = backTargetFor(from)

  return (
    <>
      {/* For /check-in#your-days; outside StaggerReveal, so it adds no gap. */}
      <ScrollToHash />
      <ViewTransition enter="reveal-enter" default="none">
        <StaggerReveal className="mx-auto max-w-5xl space-y-6">
          <div className="mx-auto max-w-2xl space-y-6">
            <div className="space-y-2">
              {back && <BackLink href={back.href} label={back.label} />}
              <h1 className="text-foreground text-2xl font-bold tracking-tight">Daily check-in</h1>
            </div>
            <DayCheckIn
              reflection={reflection}
              canTalkToCy={offerCy}
              note={yourDays.notes[reflection.date] ?? null}
              measureFields={measureFields}
            />
          </div>
          <YourDays
            today={yourDays.today}
            birthYear={yourDays.birthYear}
            ratings={yourDays.ratings}
            notes={yourDays.notes}
            joined={yourDays.joined}
          />
        </StaggerReveal>
      </ViewTransition>
    </>
  )
}
