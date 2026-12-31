import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirectToLoginAt } from '@/server/login-redirect'
import { notFound } from 'next/navigation'
import {
  getFriendPreviewWeekEvents,
  getProfileByUsername,
  getProfileWeekEvents,
} from '@/server/queries/profile'
import { getFriendshipBetween, type FriendshipRow } from '@/server/queries/friends'
import { getFriendGoalPreview, getFriendGoalProgress } from '@/server/queries/friend-goals'
import { ProfileHeader } from '@/components/profile/profile-header'
import { ProfileWeekView } from '@/components/profile/profile-week-view'
import { FriendButton, type FriendshipView } from '@/components/profile/friend-button'
import { FriendPreviewBanner } from '@/components/profile/friend-preview-banner'
import { FriendGoals } from '@/components/profile/friend-goals'
import { isFriendPreview } from '@/lib/profile-preview'
import { StaggerReveal } from '@/lib/ui'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { resolveWeekStart } from '@/lib/calendar-week-param'

export const metadata: Metadata = { title: 'Profile | Cybond' }

interface ProfilePageProps {
  readonly params: Promise<{ username: string }>
  readonly searchParams: Promise<{ week?: string; as?: string | string[] }>
}

interface FriendshipViewResult {
  readonly view: FriendshipView
  readonly friendshipId: string | null
}

/** Derives the viewer's relationship to the profile owner from their friendship row, if any. */
function deriveFriendshipView(
  friendship: FriendshipRow | null,
  viewerId: string,
): FriendshipViewResult {
  if (friendship === null) return { view: 'none', friendshipId: null }
  if (friendship.status === 'accepted') return { view: 'friends', friendshipId: friendship.id }
  const view: FriendshipView = friendship.requesterId === viewerId ? 'outgoing' : 'incoming'
  return { view, friendshipId: friendship.id }
}

/**
 * Identity (A8, activity-model wave) plus a viewer-scoped, server-sanitized
 * read-only week view (visibility-w1 wave — see `getProfileWeekEvents`), plus
 * a friend-request control for non-owner viewers (cybond-friends wave), plus
 * the goals the owner shares as progress, to accepted friends only (FriendGoals
 * renders nothing without any, so the page never says whether they exist).
 * `WeekCalendarView` must never render inside `StaggerReveal` (it renders
 * exclusively from internal `localEvents`), so only the header section is
 * staggered; the week view is a plain sibling. Header to week: 24px on
 * phones, 32px from sm.
 */
export default async function ProfilePage({
  params,
  searchParams,
}: ProfilePageProps): Promise<React.JSX.Element> {
  const { username } = await params
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt(`/u/${username}`)

  const identity = await getProfileByUsername(session.user.id, username)
  if (identity === null) notFound()

  const { week, as } = await searchParams
  const timeZone = await getViewerTimeZone()
  const weekStart = resolveWeekStart(week, timeZone)
  // `?as=friend` (cybond-specs#17) is honoured for the owner ONLY: their own
  // rows through the resolver's friend row. Anyone else's param is ignored.
  const preview = identity.isOwner && isFriendPreview(as)
  const events = preview
    ? await getFriendPreviewWeekEvents(session.user.id, weekStart, timeZone)
    : await getProfileWeekEvents(session.user.id, identity.id, weekStart, timeZone)
  // Shared goals (cybond-specs#39 slice 5): the friendship check is bound in
  // the query's own WHERE, and the session is the only viewer. The owner's
  // plain view and every non-friend read nothing.
  const sharedGoals = preview
    ? await getFriendGoalPreview()
    : await getFriendGoalProgress(identity.id)

  const friendship = identity.isOwner
    ? null
    : await getFriendshipBetween(session.user.id, identity.id)
  const { view, friendshipId } = deriveFriendshipView(friendship, session.user.id)
  // The viewer's own clock preference, never the profile owner's.
  const prefs = await getCalendarPrefs()

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <div className="mx-auto max-w-5xl space-y-6 sm:space-y-8">
        <StaggerReveal className="space-y-4">
          {preview && <FriendPreviewBanner />}
          <ProfileHeader
            identity={identity}
            action={
              !identity.isOwner ? (
                <FriendButton
                  profileUserId={identity.id}
                  profileName={identity.name ?? identity.username}
                  view={view}
                  friendshipId={friendshipId}
                />
              ) : undefined
            }
          />
        </StaggerReveal>
        <FriendGoals goals={sharedGoals} />
        <ProfileWeekView
          events={events}
          weekStart={weekStart}
          timeZone={timeZone}
          use24h={prefs?.use24h ?? false}
        />
      </div>
    </ViewTransition>
  )
}
