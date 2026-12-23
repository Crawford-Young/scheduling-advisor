import { KeyRound, Link2, UserRound, type LucideIcon } from 'lucide-react'
import Link from 'next/link'

import { WeekPreview } from '@/components/home/week-preview'
import { AppThemeToggle } from '@/components/layout/app-theme-toggle'
import { BrandCrest } from '@/components/layout/brand-mark'
import { LoginAmbient } from '@/components/login/login-ambient'
import { Button, MagneticButton } from '@/lib/ui'
import { cn } from '@/lib/utils'

// 44px tall, so each policy link is a full phone tap target.
const POLICY_LINK_CLASS = 'inline-flex min-h-11 items-center underline-offset-4 hover:underline'

interface TrustCardProps {
  readonly icon: LucideIcon
  readonly title: string
  readonly className?: string
  readonly children: React.ReactNode
}

function TrustCard({ icon: Icon, title, className, children }: TrustCardProps): React.JSX.Element {
  return (
    <div
      className={cn(
        'border-border bg-card text-muted-foreground space-y-4 rounded-xl border p-6 text-sm leading-relaxed shadow',
        className,
      )}
    >
      <Icon className="text-accent-text size-6" aria-hidden="true" />
      <h3 className="text-foreground text-lg font-semibold">{title}</h3>
      {children}
    </div>
  )
}

/**
 * The signed-out face of `/`. Google's OAuth brand review reads this page, so
 * every Google Calendar statement below must stay true to the code: the scopes
 * in `src/lib/google-calendar-scopes.ts`, the connect/disconnect actions in
 * `src/server/actions/google-calendar.ts`, the import in
 * `src/server/google-import/`, and the token encryption in
 * `src/lib/token-crypto.ts`. Change the copy when that code changes.
 *
 * No `StaggerReveal`/`SplitText` here (nor on `/login`): their mount animations
 * reject with an unhandled `AbortError` when happy-dom cancels them on unmount,
 * which fails the unmocked render in the unit suite.
 */
export function PublicHome(): React.JSX.Element {
  return (
    <div className="bg-background relative flex min-h-dvh flex-col">
      <LoginAmbient />
      <header className="border-border relative border-b">
        <div className="mx-auto flex h-14 w-full max-w-5xl items-center justify-between px-6">
          <BrandCrest className="text-accent-text size-8" />
          <div className="-mr-4 flex items-center gap-2">
            <AppThemeToggle />
            <Button asChild variant="ghost" className="min-h-11">
              <Link href="/login">Sign in</Link>
            </Button>
          </div>
        </div>
      </header>

      <main className="relative mx-auto flex w-full max-w-5xl flex-1 flex-col gap-16 px-6 py-16">
        <section className="grid items-center gap-12 lg:grid-cols-2">
          <div className="flex flex-col items-start gap-6">
            <h1 className="text-foreground text-7xl font-bold tracking-[-0.04em]">Cybond</h1>
            <p className="text-foreground text-2xl font-semibold tracking-tight">
              Bond to what matters.
            </p>
            <p className="text-muted-foreground leading-relaxed">
              Cybond is a week calendar for the habits you want to keep up. Give each habit a weekly
              target, put single or repeating events on your calendar, show friends your week at the
              level of detail you choose, and ask Cy, the built-in assistant, to propose events that
              you approve before they are added.
            </p>
            <MagneticButton asChild size="lg">
              <Link href="/login">Continue with Google</Link>
            </MagneticButton>
          </div>
          <WeekPreview />
        </section>

        <section className="space-y-6">
          <h2 className="text-foreground text-3xl font-semibold tracking-[-0.02em]">
            How Cybond uses your Google Calendar
          </h2>
          {/* The long card takes the second column whole, so the reading order stays 1, 2, 3. */}
          <div className="grid items-stretch gap-4 lg:grid-cols-2">
            <TrustCard icon={UserRound} title="Sign-in only">
              <p>
                Signing in with Google asks only for your name, email address and profile image. It
                never asks for access to your calendar.
              </p>
            </TrustCard>
            <TrustCard icon={Link2} title="Optional connect" className="lg:row-span-2">
              <p>
                Connecting Google Calendar is optional and separate from sign-in. You start it
                yourself, from Settings or when Cy needs it to add an event, and Google asks for
                your consent again, for this permission:
              </p>
              <ul className="list-disc space-y-3 pl-5">
                <li>
                  <strong className="text-foreground">
                    See, create, change, and delete events on Google calendars you own
                  </strong>{' '}
                  — used to add an event to your primary Google Calendar when you accept a time Cy
                  suggests.
                </li>
              </ul>
              <p>
                Importing events from Google Calendar is a further option you turn on in Settings.
                It asks for two more permissions, both read-only:
              </p>
              <ul className="list-disc space-y-3 pl-5">
                <li>
                  <strong className="text-foreground">View events on all your calendars</strong> —
                  used to read the events of the calendars you pick.
                </li>
                <li>
                  <strong className="text-foreground">
                    See the list of Google calendars you&apos;re subscribed to
                  </strong>{' '}
                  — used to show the calendars you can pick from.
                </li>
              </ul>
              <p>
                Cybond then copies the events of the calendars you pick, with their title, time,
                location and description, into your Cybond calendar as your own private events.
              </p>
            </TrustCard>
            <TrustCard icon={KeyRound} title="Encrypted tokens">
              <p>
                The tokens Google issues for this connection are encrypted at rest. Your Google
                Calendar data is not sold and not used for advertising.
              </p>
              <p>
                You can disconnect any time from Settings. Disconnecting revokes the grant at
                Google, deletes the stored tokens and stops the import, and you choose whether to
                keep the imported events or remove the upcoming ones. The Privacy page linked below
                has the details.
              </p>
            </TrustCard>
          </div>
        </section>

        <p className="text-muted-foreground flex items-center justify-center gap-4 text-sm">
          <Link href="/privacy" className={POLICY_LINK_CLASS}>
            Privacy
          </Link>
          <Link href="/terms" className={POLICY_LINK_CLASS}>
            Terms
          </Link>
        </p>
      </main>
    </div>
  )
}
