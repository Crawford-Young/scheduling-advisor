import { redirect } from 'next/navigation'

import { auth } from '@/auth'
import { PublicHome } from '@/components/home/public-home'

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
