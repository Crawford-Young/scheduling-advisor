import * as React from 'react'
import { ViewTransition } from 'react'
import { redirect } from 'next/navigation'
import { eq } from 'drizzle-orm'
import { Coins, LogOut, Settings, User } from 'lucide-react'
import { auth, signOut } from '@/auth'
import { db } from '@/db'
import { users } from '@/db/schema'
import { PageHeader, StaggerReveal } from '@/lib/ui'
import { getTokenBalance } from '@/server/queries/tokens'
import { LIST_ROW_CLASS, ListRowLink } from '@/components/ui-shims/list-row'

const ICON_CLASS = 'h-4 w-4'

/**
 * The phone tab bar's Me tab: Profile, Tokens and Settings as one list of
 * plain rows, then Sign out. Identity comes only from `auth()` here.
 */
export default async function MePage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')

  const [balance, profileUser] = await Promise.all([
    getTokenBalance(session.user.id),
    db.query.users.findFirst({
      columns: { username: true },
      where: eq(users.id, session.user.id),
    }),
  ])
  const username = profileUser?.username ?? null

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <StaggerReveal className="mx-auto max-w-2xl space-y-6">
        <PageHeader title="Me" />
        <nav aria-label="Account">
          <ul className="divide-border divide-y">
            <ListRowLink
              href={username ? `/u/${username}` : '/settings#profile'}
              icon={<User className={ICON_CLASS} />}
              label="Profile"
              detail={username ? `@${username}` : 'Choose a username'}
            />
            <ListRowLink
              href="/tokens"
              icon={<Coins className={ICON_CLASS} />}
              label="Tokens"
              detail={String(balance)}
            />
            <ListRowLink
              href="/settings"
              icon={<Settings className={ICON_CLASS} />}
              label="Settings"
            />
          </ul>
        </nav>
        <form
          action={async () => {
            'use server'
            await signOut({ redirectTo: '/login' })
          }}
        >
          <button type="submit" className={LIST_ROW_CLASS}>
            <LogOut className={`text-muted-foreground shrink-0 ${ICON_CLASS}`} aria-hidden="true" />
            <span className="font-medium">Sign out</span>
          </button>
        </form>
      </StaggerReveal>
    </ViewTransition>
  )
}
