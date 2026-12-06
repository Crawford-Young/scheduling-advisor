import { auth, signOut } from '@/auth'
import { redirect } from 'next/navigation'
import { AppShell, Avatar, AvatarFallback, AvatarImage, Toaster } from '@/lib/ui'
import { ActiveSidebarItem } from '@/components/layout/active-sidebar-item'
import { ResponsiveSidebar } from '@/components/layout/responsive-sidebar'
import { NavProgressProvider } from '@/components/layout/nav-progress'
import { BrandMark } from '@/components/layout/brand-mark'
import { SplashAnimationClient } from '@/components/splash/splash-animation-client'
import { SplashProvider } from '@/components/splash/splash-provider'
import { TokenChipLive } from '@/components/layout/token-chip-live'
import { ChatPopup } from '@/components/chat/chat-popup'
import { GlobalSearch } from '@/components/search/global-search'
import { getTokenBalance } from '@/server/queries/tokens'
import { SharingSetupGate } from '@/components/sharing/sharing-setup-gate'
import { ViewerTimeZoneSync } from '@/components/layout/viewer-time-zone-sync'
import { db } from '@/db'
import { users } from '@/db/schema'
import { eq } from 'drizzle-orm'
import {
  Calendar,
  Coins,
  ListChecks,
  LogOut,
  MessageSquare,
  Settings,
  User,
  UserSearch,
  Users,
} from 'lucide-react'
import Image from 'next/image'
import React from 'react'

const NAV_ITEMS_BEFORE_PROFILE = [
  { label: 'Calendar', href: '/calendar', icon: <Calendar className="h-4 w-4" /> },
  { label: 'Habits', href: '/habits', icon: <ListChecks className="h-4 w-4" /> },
  { label: 'Reflections', href: '/reflections', icon: <MessageSquare className="h-4 w-4" /> },
  { label: 'People', href: '/feed', icon: <UserSearch className="h-4 w-4" /> },
  { label: 'Friends', href: '/friends', icon: <Users className="h-4 w-4" /> },
] as const

const NAV_ITEMS_AFTER_PROFILE = [
  { label: 'Tokens', href: '/tokens', icon: <Coins className="h-4 w-4" /> },
  { label: 'Settings', href: '/settings', icon: <Settings className="h-4 w-4" /> },
] as const

interface AppLayoutProps {
  readonly children: React.ReactNode
}

export default async function AppLayout({ children }: AppLayoutProps): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')

  const tokenBalance = await getTokenBalance(session.user.id)
  const profileUser = await db.query.users.findFirst({
    columns: { username: true },
    where: eq(users.id, session.user.id),
  })
  const sidebarHeader = (
    <div className="border-border flex h-14 shrink-0 items-center gap-2.5 border-b px-4">
      <Image
        src="/cybond.png"
        alt="Cybond"
        width={28}
        height={28}
        className="shrink-0 rounded-lg"
      />
      <BrandMark />
    </div>
  )

  const sidebarCollapsedHeader = (
    <div className="border-border flex h-14 shrink-0 items-center justify-center border-b">
      <Image
        src="/cybond.png"
        alt="Cybond"
        width={28}
        height={28}
        className="shrink-0 rounded-lg"
      />
    </div>
  )

  const userAvatar = (
    <Avatar size="sm">
      <AvatarImage src={session.user.image ?? undefined} alt={session.user.name ?? 'User'} />
      <AvatarFallback>{(session.user.name ?? 'U')[0]}</AvatarFallback>
    </Avatar>
  )

  // h-10 w-10: a 40px tap target. On the collapsed w-14 rail (minus its border-r and the
  // footer's p-2) the content box is 39px; the extra pixel lands in the footer's padding,
  // which its overflow-hidden does not clip.
  const signOutForm = (
    <form
      action={async () => {
        'use server'
        await signOut({ redirectTo: '/login' })
      }}
    >
      <button
        type="submit"
        aria-label="Sign out"
        className="text-muted-foreground hover:text-foreground hover:bg-muted flex h-10 w-10 shrink-0 items-center justify-center rounded-md transition-colors"
      >
        <LogOut className="h-4 w-4" aria-hidden="true" />
      </button>
    </form>
  )

  const sidebarFooter = (
    <div className="flex w-full items-center gap-2.5">
      {userAvatar}
      <p className="text-foreground min-w-0 flex-1 truncate text-xs font-medium">
        {session.user.name ?? 'User'}
      </p>
      {signOutForm}
    </div>
  )

  const sidebarCollapsedFooter = (
    <div className="flex w-full flex-col items-center gap-2">
      {userAvatar}
      {signOutForm}
    </div>
  )

  return (
    <SplashProvider>
      {/* First in the DOM so its pre-hydration cover arrives before the page
          content in the stream; app routes only, never a public page or the
          404 (#117). */}
      <SplashAnimationClient />
      <NavProgressProvider>
        {/* Sized by its insets, not h-screen: AdSense rewrites `height` (and a
            min-height) on every ancestor of its slot (#152), never the insets. */}
        <AppShell
          className="fixed inset-0 h-auto"
          sidebar={
            <ResponsiveSidebar
              header={sidebarHeader}
              collapsedHeader={sidebarCollapsedHeader}
              footer={sidebarFooter}
              collapsedFooter={sidebarCollapsedFooter}
            >
              {NAV_ITEMS_BEFORE_PROFILE.map((item) => (
                <ActiveSidebarItem
                  key={item.href}
                  icon={item.icon}
                  label={item.label}
                  href={item.href}
                />
              ))}
              {profileUser?.username && (
                <ActiveSidebarItem
                  key="profile"
                  icon={<User className="h-4 w-4" />}
                  label="Profile"
                  href={`/u/${profileUser.username}`}
                />
              )}
              {NAV_ITEMS_AFTER_PROFILE.map((item) => (
                <ActiveSidebarItem
                  key={item.href}
                  icon={item.icon}
                  label={item.label}
                  href={item.href}
                />
              ))}
            </ResponsiveSidebar>
          }
          topbar={
            <header className="border-border grid h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b px-4 sm:grid-cols-[1fr_minmax(0,28rem)_1fr] sm:gap-4">
              <div className="hidden sm:block" />
              <GlobalSearch username={profileUser?.username ?? null} />
              <div className="flex items-center justify-end gap-4">
                <TokenChipLive initialBalance={tokenBalance} />
              </div>
            </header>
          }
        >
          <div className="h-full p-4 sm:p-6">{children}</div>
        </AppShell>
      </NavProgressProvider>
      <ChatPopup />
      {/* The one-time sharing setup step (cybond-specs#8). Public pages never
          reach this layout. */}
      <SharingSetupGate />
      {/* Writes the tz cookie the server's week maths reads (#85). */}
      <ViewerTimeZoneSync />
      <Toaster />
    </SplashProvider>
  )
}
