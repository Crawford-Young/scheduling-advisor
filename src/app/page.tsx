import type { Metadata } from 'next'
import { redirect } from 'next/navigation'

import { openSession } from '@/auth'
import { PublicHome } from '@/components/home/public-home'
import { VERIFY_PATH } from '@/lib/login-callback'
import { publicPageMetadata } from '@/lib/public-page-metadata'

export const metadata: Metadata = publicPageMetadata({
  path: '/',
  title: 'Cybond | A week calendar for your habits',
  description:
    'Cybond is a week calendar for the habits you want to keep up. Give each habit a weekly target and put single or repeating events on your calendar.',
})

/**
 * `/` is public: signed-out visitors (and Google's OAuth brand review) get the
 * page describing Cybond and its Google Calendar use; signed-in visitors go
 * straight to their calendar, or to the second step while it is still to pass:
 * a sign-in with nowhere else to go lands here. The proxy matcher deliberately leaves `/` out.
 */
export default async function HomePage(): Promise<React.JSX.Element> {
  const { session, pending } = await openSession()
  if (pending) return redirect(VERIFY_PATH)
  if (session) return redirect('/calendar')
  return <PublicHome />
}
