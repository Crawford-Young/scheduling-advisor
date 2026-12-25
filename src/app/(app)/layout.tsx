import { auth, signOut } from '@/auth'
import { headers } from 'next/headers'
import { PATHNAME_HEADER } from '@/lib/login-callback'
import { redirectToLoginAt } from '@/server/login-redirect'
import { AppShell, Avatar, AvatarFallback, AvatarImage } from '@/lib/ui'
import { ActiveSidebarItem } from '@/components/layout/active-sidebar-item'
import { ResponsiveSidebar } from '@/components/layout/responsive-sidebar'
import { NavProgressProvider } from '@/components/layout/nav-progress'
import { BRAND_WORDMARK, BrandCrest, BrandMark } from '@/components/layout/brand-mark'
import { SplashAnimationClient } from '@/components/splash/splash-animation-client'
import { SplashProvider } from '@/components/splash/splash-provider'
import { TokenChipLive } from '@/components/layout/token-chip-live'
import { SignOutForm } from '@/components/layout/sign-out-form'
import { QuoteLine } from '@/components/layout/quote-line'
import { ClockSettingProvider } from '@/components/chat/clock-setting'
import { ChatPopup } from '@/components/chat/chat-popup'
import { GlobalSearch } from '@/components/search/global-search'
import { getCalendarPrefsForUser } from '@/server/queries/calendar-prefs'
import { getTokenBalance } from '@/server/queries/tokens'
import { SharingSetupGate } from '@/components/sharing/sharing-setup-gate'
import { ViewerTimeZoneSync } from '@/components/layout/viewer-time-zone-sync'
import { TimeZoneCapture } from '@/components/layout/time-zone-capture'
import { getStoredTimeZone } from '@/server/queries/user-time-zone'
import { reportError } from '@/lib/report-error'
import { PwaBootstrap } from '@/components/layout/pwa-bootstrap'
import { env } from '@/env'
import { SessionReminders } from '@/components/reminders/session-reminders'
import { ensureDefaultUsername } from '@/server/default-username'
import { getActiveSignupDeal } from '@/server/promotions'
import { LogOut } from 'lucide-react'
import type { Viewport } from 'next'
import React from 'react'
import { navItemsFor, sidebarNavFor } from '@/lib/app-nav'
import { BottomTabBar } from '@/components/ui-shims/bottom-tab-bar'
import { SHELL_BOTTOM_PADDING_CLASS } from '@/lib/shell-padding'
import { FeedbackSlot } from '@/components/feedback/feedback-slot'

// Lets app pages run under the iOS home indicator, so the tab bar's
// env(safe-area-inset-bottom) padding is non-zero there.
export const viewport: Viewport = { viewportFit: 'cover' }

const SIDEBAR_CREST_CLASS = 'text-accent-text size-7 shrink-0'

interface AppLayoutProps {
  readonly children: React.ReactNode
}

export default async function AppLayout({ children }: AppLayoutProps): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) {
    // The layout renders before its page does, so it is the redirect a signed-out
    // visitor meets first; the proxy stamped the address they asked for (#483).
    redirectToLoginAt((await headers()).get(PATHNAME_HEADER) ?? '')
  }

  // The deal is named in the chat popup's out-of-tokens note (cybond-specs#21);
  // getActiveSignupDeal never throws.
  const [tokenBalance, signupDeal, storedTimeZone, prefs] = await Promise.all([
    getTokenBalance(session.user.id),
    getActiveSignupDeal(),
    // Fails soft: without the stored zone the page renders and skips the capture.
    getStoredTimeZone(session.user.id).catch((error: unknown) => {
      reportError(error)
      return null
    }),
    // Fails soft too: the chat cards then write their times with AM and PM.
    getCalendarPrefsForUser(session.user.id).catch((error: unknown) => {
      reportError(error)
      return null
    }),
  ])
  const use24h = prefs?.use24h ?? false
  // Lazy path for users created before generated usernames (cybond-specs#15):
  // a null username gets one here, on the first signed-in page they open.
  const username = await ensureDefaultUsername(session.user.id)
  const navItems = navItemsFor(username)
  const sidebarItems = sidebarNavFor(username)
  const sidebarHeader = (
    <div className="border-border flex h-14 shrink-0 items-center gap-2.5 border-b px-4">
      <BrandCrest className={SIDEBAR_CREST_CLASS} />
      <BrandMark />
    </div>
  )

  const sidebarCollapsedHeader = (
    <div className="border-border flex h-14 shrink-0 items-center justify-center border-b">
      <BrandCrest className={SIDEBAR_CREST_CLASS} />
      <span className="sr-only">{BRAND_WORDMARK}</span>
    </div>
  )

  // data-feedback-widget: the report screenshot skips this image, so the CSP never
  // refuses the cross-origin avatar fetch (#673). A literal, not the library's
  // FEEDBACK_WIDGET_ATTR: that import is a client reference here.
  const userAvatar = (
    <Avatar size="sm">
      <AvatarImage
        src={session.user.image ?? undefined}
        alt={session.user.name ?? 'User'}
        data-feedback-widget=""
      />
      <AvatarFallback>{(session.user.name ?? 'U')[0]}</AvatarFallback>
    </Avatar>
  )

  // h-10 w-10: a 40px tap target. On the collapsed w-14 rail (minus its border-r and the
  // footer's p-2) the content box is 39px; the extra pixel lands in the footer's padding,
  // which its overflow-hidden does not clip.
  // The focus ring is inset, so that box never cuts it off either.
  const signOutForm = (
    <SignOutForm
      action={async () => {
        'use server'
        await signOut({ redirectTo: '/login' })
      }}
      label="Sign out"
      className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring flex h-10 w-10 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
    >
      <LogOut className="h-4 w-4" aria-hidden="true" />
    </SignOutForm>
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
    <ClockSettingProvider use24h={use24h}>
      <SplashProvider>
        {/* First in the DOM so its pre-hydration cover arrives before the page
          content in the stream; app routes only, never a public page or the
          404 (#117). */}
        <SplashAnimationClient />
        <NavProgressProvider>
          {/* Sized by its insets, not h-screen: AdSense rewrites `height` (and a
            min-height) on every ancestor of its slot (#152), never the insets.
            On phones it ends where the tab bar starts: both read the one
            --tab-bar-clearance (globals.css, src/lib/tab-bar.ts). */}
          <AppShell
            className="fixed inset-0 h-auto pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] max-md:bottom-(--tab-bar-clearance)"
            sidebar={
              <ResponsiveSidebar
                className="max-md:hidden"
                header={sidebarHeader}
                collapsedHeader={sidebarCollapsedHeader}
                footer={sidebarFooter}
                collapsedFooter={sidebarCollapsedFooter}
              >
                {sidebarItems.map((item) => (
                  <ActiveSidebarItem
                    key={item.href}
                    icon={<item.icon className="h-4 w-4" />}
                    label={item.label}
                    href={item.href}
                    activePrefixes={item.activePrefixes}
                  />
                ))}
              </ResponsiveSidebar>
            }
            topbar={
              <>
                <header className="border-border grid h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b px-4 sm:grid-cols-[1fr_minmax(0,28rem)_1fr] sm:gap-4">
                  <div className="hidden sm:block" />
                  <GlobalSearch username={username} />
                  <div className="flex items-center justify-end gap-4">
                    {/* Admins only, decided on the server (cybond-specs#16). */}
                    <FeedbackSlot />
                    <TokenChipLive initialBalance={tokenBalance} />
                  </div>
                </header>
                {/* Under the top bar and outside the scroller, so it never scrolls
                  away; absent on focused flows (cybond-specs#35). */}
                <QuoteLine />
              </>
            }
          >
            {/* Grows with its page (main is a column flex box around it, see
              globals.css), so the bottom gutter follows long content. From md
              it clears the fixed Cy fab: 96px, the fab's 56px, its 24px inset
              and a 16px gap; chat hides the fab and opts out (data-no-fab). */}
            <div
              data-app-content
              className={`flex-[1_0_auto] p-4 sm:p-6 ${SHELL_BOTTOM_PADDING_CLASS} md:has-[[data-no-fab]]:pb-6`}
            >
              {children}
            </div>
          </AppShell>
          <BottomTabBar
            tabs={navItems.map((item) => ({
              label: item.label,
              href: item.href,
              icon: <item.icon className="h-5 w-5" />,
              activePrefixes: item.activePrefixes,
            }))}
          />
        </NavProgressProvider>
        <ChatPopup signupDeal={signupDeal} />
        {/* The one-time sharing setup step (cybond-specs#8). Public pages never
          reach this layout. */}
        <SharingSetupGate userId={session.user.id} />
        {/* Writes the tz cookie the server's week maths reads (#85). */}
        <ViewerTimeZoneSync />
        {/* Stores the browser's zone while users.timezone is the default (#362). */}
        {storedTimeZone !== null && <TimeZoneCapture storedTimeZone={storedTimeZone} />}
        {/* Push service worker, the install prompt Settings offers (cybond-specs#5) and
          renewal of a push subscription made under a rotated VAPID key (#834). */}
        <PwaBootstrap vapidPublicKey={env.NEXT_PUBLIC_VAPID_PUBLIC_KEY} />
        {/* In-app session reminders, fetched on navigation and focus (cybond-specs#5). */}
        <SessionReminders />
      </SplashProvider>
    </ClockSettingProvider>
  )
}
