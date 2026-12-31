import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import { redirectToLoginAt } from '@/server/login-redirect'
import { eq } from 'drizzle-orm'
import { ClipboardCheck, Coins, Goal, LayoutTemplate, LogOut, Plug, Settings } from 'lucide-react'
import { auth, signOut } from '@/auth'
import { db } from '@/db'
import { users } from '@/db/schema'
import { StaggerReveal } from '@/lib/ui'
import { getTokenBalance } from '@/server/queries/tokens'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getFriendCounts } from '@/server/queries/friends'
import { getMyGear } from '@/server/queries/gear'
import { LIST_ROW_CLASS, ListRowLink } from '@/components/ui-shims/list-row'
import { FriendCounts, ProfileCard } from '@/components/me/profile-card'
import { FriendsSeeControls } from '@/components/me/friends-see-controls'
import { SignOutForm } from '@/components/layout/sign-out-form'
import { MyGear } from '@/components/me/my-gear'

export const metadata: Metadata = { title: 'Me | Cybond' }

const ICON_CLASS = 'h-4 w-4'
const FRIENDS_SEE_HEADING_ID = 'me-friends-see'

/**
 * The phone tab bar's Me tab (cybond-specs#17): the member's profile card
 * with the friend counts, "What friends see" (the two sharing defaults), "My
 * gear" (owner-only, docs/agents/gear.md), then the Account list and Sign out.
 * Identity comes only from `auth()` here.
 */
export default async function MePage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/me')
  const userId = session.user.id

  const [balance, prefs, counts, gear, profileUser] = await Promise.all([
    getTokenBalance(userId),
    getCalendarPrefs(),
    getFriendCounts(userId),
    getMyGear(),
    db.query.users.findFirst({
      columns: { username: true, name: true, image: true, bio: true },
      where: eq(users.id, userId),
    }),
  ])

  return (
    <ViewTransition enter="reveal-enter" default="none">
      {/* The h1 sits outside StaggerReveal so it is not a stagger item with
          an in-flow box and a space-y gap of its own. */}
      <div>
        <h1 className="sr-only">Me</h1>
        <StaggerReveal className="mx-auto max-w-2xl space-y-6">
          <div className="bg-card border-border space-y-3 rounded-xl border p-4 sm:p-6">
            <ProfileCard
              name={profileUser?.name ?? null}
              username={profileUser?.username ?? null}
              image={profileUser?.image ?? null}
              bio={profileUser?.bio ?? null}
            />
            <FriendCounts friends={counts.friends} requests={counts.requests} />
          </div>
          <section aria-labelledby={FRIENDS_SEE_HEADING_ID} className="space-y-2">
            <h2 id={FRIENDS_SEE_HEADING_ID} className="text-foreground text-base font-semibold">
              What friends see
            </h2>
            <FriendsSeeControls
              defaultVisibility={prefs?.defaultVisibility ?? 'private'}
              shareDetailsByDefault={prefs?.shareDetailsByDefault ?? false}
            />
          </section>
          <MyGear gear={gear} />
          <nav aria-label="Account">
            <ul className="divide-border divide-y">
              {/* The check-in is sidebar-only, so this row is how phones reach it. */}
              <ListRowLink
                href="/check-in?from=me"
                icon={<ClipboardCheck className={ICON_CLASS} />}
                label="Daily check-in"
              />
              {/* Goals is sidebar-only, so this row is how phones reach it. */}
              <ListRowLink href="/goals" icon={<Goal className={ICON_CLASS} />} label="Goals" />
              {/* Templates is sidebar-only too (#828). */}
              <ListRowLink
                href="/templates?from=me"
                icon={<LayoutTemplate className={ICON_CLASS} />}
                label="Templates"
              />
              <ListRowLink
                href="/settings?from=me"
                icon={<Settings className={ICON_CLASS} />}
                label="Settings"
              />
              <ListRowLink
                href="/settings?from=me#integrations"
                icon={<Plug className={ICON_CLASS} />}
                label="Integrations"
              />
              <ListRowLink
                href="/tokens"
                icon={<Coins className={ICON_CLASS} />}
                label="Tokens"
                detail={String(balance)}
              />
            </ul>
          </nav>
          <SignOutForm
            action={async () => {
              'use server'
              await signOut({ redirectTo: '/login' })
            }}
            className={LIST_ROW_CLASS}
          >
            <LogOut className={`text-muted-foreground shrink-0 ${ICON_CLASS}`} aria-hidden="true" />
            <span className="font-medium">Sign out</span>
          </SignOutForm>
        </StaggerReveal>
      </div>
    </ViewTransition>
  )
}
