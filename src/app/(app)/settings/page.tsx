import { ViewTransition, type CSSProperties } from 'react'
import { auth } from '@/auth'
import { redirect } from 'next/navigation'
import { db } from '@/db'
import { users } from '@/db/schema'
import { eq } from 'drizzle-orm'
import { SettingsForm } from './settings-form'
import { ProfileSection } from './profile-section'
import { IntegrationsSection } from './integrations-section'
import { AppearanceSection } from './appearance-section'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getCalendarConnection } from '@/server/queries/google-calendar-connection'
import {
  DEFAULT_WAKE_MINUTES,
  DEFAULT_SLEEP_MINUTES,
  MAX_DISPLAY_MINUTES,
} from '@/lib/calendar-windows'
import { StaggerReveal } from '@/lib/ui'
import { SettingsNav } from './settings-nav'

// Scroll offset for anchored sections, so one lands below the sticky strip
// rather than under it: pt-6 (1.5rem) + the size="sm" button's h-8 (2rem)
// + pb-3 (0.75rem) + the 1px border-b = 69px. Measured against the rendered
// strip at QA, not trusted from this arithmetic.
const SETTINGS_NAV_STYLE = { '--settings-nav-h': '4.3125rem' } as CSSProperties

export default async function SettingsPage() {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')
  const user = await db.query.users.findFirst({ where: eq(users.id, session.user.id) })
  const prefs = await getCalendarPrefs()
  const calendarStatus = await getCalendarConnection(session.user.id)

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <div className="mx-auto max-w-5xl" style={SETTINGS_NAV_STYLE}>
        {/* Scrolls away above the strip. Its mb-6 and the nav's -mt-6 collapse
            to zero, so the strip starts flush under it and, once stuck, keeps
            the height --settings-nav-h describes. */}
        <h1 className="text-foreground mb-6 text-2xl font-bold tracking-tight">Settings</h1>
        <SettingsNav />
        <StaggerReveal className="space-y-10 pt-6">
          {/* Appearance sits under Profile, not in a tab of its own: at 390 px
              the three tabs fill 272 of the strip's 310 px, so a fourth would
              overflow it; and not in the Calendar card, whose fields wait for
              Save while this switch applies at once. */}
          <section id="profile" className="scroll-mt-[var(--settings-nav-h)] space-y-4">
            <ProfileSection
              initialName={user?.name ?? ''}
              initialBio={user?.bio ?? ''}
              initialUsername={user?.username ?? ''}
            />
            <AppearanceSection />
          </section>
          <section id="calendar" className="scroll-mt-[var(--settings-nav-h)]">
            <SettingsForm
              initialWakeMinutes={prefs?.workingHoursStart ?? DEFAULT_WAKE_MINUTES}
              // TimeInput has no 24:00 representation; migrated hour-24 (1440) rows clamp to 23:59.
              initialSleepMinutes={Math.min(
                prefs?.workingHoursEnd ?? DEFAULT_SLEEP_MINUTES,
                MAX_DISPLAY_MINUTES,
              )}
              initialUse24h={prefs?.use24h ?? false}
              initialDayOverrides={prefs?.dayOverrides ?? {}}
              initialTtlDays={prefs?.ttlDays ?? null}
              initialDefaultVisibility={prefs?.defaultVisibility ?? 'private'}
              initialShareDetailsByDefault={prefs?.shareDetailsByDefault ?? false}
            />
          </section>
          <section id="integrations" className="scroll-mt-[var(--settings-nav-h)] pb-32">
            <IntegrationsSection status={calendarStatus} />
          </section>
        </StaggerReveal>
      </div>
    </ViewTransition>
  )
}
