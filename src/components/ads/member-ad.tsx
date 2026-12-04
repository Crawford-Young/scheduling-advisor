import * as React from 'react'
import { auth } from '@/auth'
import { env } from '@/env'
import { adsDisabled, planSeesAds, resolveAdSlot } from '@/lib/adsense'
import { AdUnit } from './ad-unit'

/**
 * The ad unit for People, Habits and Reflections (#129), decided on the
 * server: a signed-in member with no plan gets it; any plan, a signed-out
 * visitor or the kill switch gets nothing at all, so no ad script loads for
 * them. Identity and plan come only from `auth()` here, never from a prop.
 */
export async function MemberAd(): Promise<React.JSX.Element | null> {
  if (adsDisabled(env.NEXT_PUBLIC_ADSENSE_DISABLED)) return null
  const session = await auth()
  if (!session?.user?.id || !planSeesAds(session.user.plan)) return null
  return <AdUnit slot={resolveAdSlot(env.NEXT_PUBLIC_ADSENSE_SLOT_CYBOND)} />
}
