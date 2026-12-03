import type { Metadata } from 'next'
import { redirect } from 'next/navigation'

import { auth } from '@/auth'
import { PublicHome } from '@/components/home/public-home'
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
 * straight to their calendar. The proxy matcher deliberately leaves `/` out.
 */
export default async function HomePage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (session?.user) return redirect('/calendar')
  return <PublicHome />
}
