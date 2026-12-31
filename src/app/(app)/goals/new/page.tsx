import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import Link from 'next/link'
import { redirectToLoginAt } from '@/server/login-redirect'
import { ArrowLeft } from 'lucide-react'
import { auth } from '@/auth'
import { localDateKey } from '@/lib/check-in-prompt'
import { gearKey } from '@/lib/gear'
import { logger } from '@/lib/logger'
import { getMyGearNames } from '@/server/queries/gear'
import { getMeasureList, getUnitPrefs } from '@/server/queries/goals'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { Button } from '@/lib/ui'
import { GoalBuilder } from '@/components/goals/goal-builder'

export const metadata: Metadata = { title: 'New goal | Cybond' }

/**
 * The keys of the owner's gear and nothing else about it, for the habits that
 * need gear. A failed read offers none of them.
 */
async function ownGearKeys(): Promise<string[]> {
  try {
    return (await getMyGearNames()).map(gearKey)
  } catch (error) {
    logger.error({ error }, 'new goal gear read failed')
    return []
  }
}

/** The goal builder (cybond-specs#39): an ongoing goal or a milestone, by hand or from templates. */
export default async function NewGoalPage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/goals/new')
  const [measures, prefs, zone, gear] = await Promise.all([
    getMeasureList(),
    getUnitPrefs(),
    getViewerTimeZone(),
    ownGearKeys(),
  ])
  const today = localDateKey(new Date(), zone)

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="space-y-2">
          <Button asChild variant="ghost" size="sm" className="-ml-3">
            <Link href="/goals">
              <ArrowLeft aria-hidden="true" />
              Goals
            </Link>
          </Button>
          <h1 className="text-lg font-semibold">New goal</h1>
        </div>
        <GoalBuilder measures={measures} prefs={prefs} today={today} gear={gear} />
      </div>
    </ViewTransition>
  )
}
