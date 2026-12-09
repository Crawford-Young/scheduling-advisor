import * as React from 'react'
import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirect } from 'next/navigation'
import { listConversations, type ConversationRow } from '@/server/queries/conversations'
import { ConversationTable } from '@/components/reflections/conversation-table'
import { ConversationFilters } from '@/components/reflections/conversation-filters'
import { NewConversationButton } from '@/components/reflections/new-conversation-button'
import { DayCheckIn, type DayCheckInProps } from '@/components/reflections/day-check-in'
import { getDayReflection } from '@/server/queries/day-reflection'
import { getCheckInMeasures } from '@/server/queries/goals'
import { answerableEvents, type DayReflection } from '@/lib/day-check-in'
import { checkInMeasureFields } from '@/lib/goals/check-in-measures'
import { getTokenBalance } from '@/server/queries/tokens'
import { getAllDayRatings, getYourDays } from '@/server/queries/day-ratings'
import { YourDays } from '@/components/day-ratings/your-days'
import { logger } from '@/lib/logger'
import { StaggerReveal } from '@/lib/ui'
import { MemberAd } from '@/components/ads/member-ad'

type ConversationType = ConversationRow['type']

const FILTER_TYPES: readonly ConversationType[] = ['check_in', 'general']
// The chat route refuses a run below one credit, so the Cy hand-off needs one.
const MIN_CHAT_CREDITS = 1

/** Whether to offer the Cy hand-off; a failed balance read hides it. */
async function canTalkToCy(userId: string): Promise<boolean> {
  try {
    return (await getTokenBalance(userId)) >= MIN_CHAT_CREDITS
  } catch (error) {
    logger.error({ error }, 'reflections balance read failed')
    return false
  }
}

type MeasureFields = NonNullable<DayCheckInProps['measureFields']>

/**
 * The goal values each answerable row of the day asks for (cybond-specs#39);
 * session rows are answered on their session page. A failed read shows the
 * check-in without them.
 */
async function dayMeasureFields(reflection: DayReflection | null): Promise<MeasureFields> {
  if (reflection === null) return {}
  try {
    const { prefs, byEvent } = await getCheckInMeasures(
      answerableEvents(reflection).map((e) => e.id),
    )
    return Object.fromEntries(
      Object.entries(byEvent).map(([id, prompts]) => [id, checkInMeasureFields(prompts, prefs)]),
    )
  } catch (error) {
    logger.error({ error }, 'reflections goal values read failed')
    return {}
  }
}

function resolveFilter(type: string | undefined): ConversationType | 'all' {
  return FILTER_TYPES.includes(type as ConversationType) ? (type as ConversationType) : 'all'
}

interface ReflectionsPageProps {
  readonly searchParams: Promise<{ type?: string; q?: string }>
}

export default async function ReflectionsPage({
  searchParams,
}: ReflectionsPageProps): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')

  const { type, q } = await searchParams
  const filter = resolveFilter(type)

  const [allConversations, reflection, offerCy, yourDays] = await Promise.all([
    listConversations(),
    getDayReflection(),
    canTalkToCy(session.user.id),
    getYourDays(),
  ])
  // The whole history feeds only the life-in-weeks grid, so it is read only
  // once a birth year is set; the year heatmap needs the year alone. The goal
  // fields need the day's event ids.
  const [lifeRatings, measureFields] = await Promise.all([
    yourDays !== null && yourDays.birthYear !== null ? getAllDayRatings() : null,
    dayMeasureFields(reflection),
  ])
  const conversations = allConversations
    .filter((c) => filter === 'all' || c.type === filter)
    .filter((c) => !q || (c.title ?? '').toLowerCase().includes(q.toLowerCase()))

  return (
    <>
      <ViewTransition enter="reveal-enter" default="none">
        {/* The hidden h1 sits outside StaggerReveal, which would wrap it in an
            in-flow box and open a space-y gap for it. */}
        <div>
          <h1 className="sr-only">Reflections</h1>
          {/* Sections 24px apart; today's check-in (cybond-specs#29) leads. */}
          <StaggerReveal className="mx-auto max-w-5xl space-y-6">
            {reflection !== null && (
              <DayCheckIn
                reflection={reflection}
                canTalkToCy={offerCy}
                note={yourDays?.notes[reflection.date] ?? null}
                measureFields={measureFields}
              />
            )}
            {/* Data surface: the control row sits 16px over the table it filters. */}
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-3">
                <ConversationFilters />
                <NewConversationButton />
              </div>
              <ConversationTable conversations={conversations} filtered={filter !== 'all' || !!q} />
            </div>
            {/* The owner's private ratings over time (cybond-specs#34) close the page. */}
            {yourDays !== null && (
              <YourDays
                today={yourDays.today}
                birthYear={yourDays.birthYear}
                ratings={lifeRatings ?? yourDays.ratings}
                notes={yourDays.notes}
                joined={yourDays.joined}
              />
            )}
          </StaggerReveal>
        </div>
      </ViewTransition>
      {/* Free members only (#129); outside the stagger so no-ad leaves no gap. */}
      <MemberAd />
    </>
  )
}
