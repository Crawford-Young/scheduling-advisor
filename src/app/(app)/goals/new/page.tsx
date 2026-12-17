import * as React from 'react'
import { ViewTransition } from 'react'
import Link from 'next/link'
import { redirectToLoginAt } from '@/server/login-redirect'
import { ArrowLeft } from 'lucide-react'
import { auth } from '@/auth'
import { localDateKey } from '@/lib/check-in-prompt'
import { getMeasureList, getUnitPrefs } from '@/server/queries/goals'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { Button } from '@/lib/ui'
import { GoalBuilder } from '@/components/goals/goal-builder'

/** The goal builder (cybond-specs#39): an ongoing goal or a milestone, by hand or from templates. */
export default async function NewGoalPage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/goals/new')
  const [measures, prefs, zone] = await Promise.all([
    getMeasureList(),
    getUnitPrefs(),
    getViewerTimeZone(),
  ])
  const today = localDateKey(new Date(), zone)

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <div className="mx-auto max-w-2xl space-y-6">
        <div className="space-y-2">
          <Button asChild variant="ghost" size="sm" className="-ml-3">
            <Link href="/goals">
              <ArrowLeft aria-hidden="true" />
              Goals
            </Link>
          </Button>
          <h1 className="text-lg font-semibold">New goal</h1>
        </div>
        <GoalBuilder measures={measures} prefs={prefs} today={today} />
      </div>
    </ViewTransition>
  )
}
