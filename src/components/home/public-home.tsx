import { CalendarSync, LockKeyhole, UserRound, type LucideIcon } from 'lucide-react'
import Link from 'next/link'

import { AppThemeToggle } from '@/components/common/app-theme-toggle'
import { WeekPreview } from '@/components/home/week-preview'
import { BrandCrest } from '@/components/layout/brand-mark'
import { Button } from '@/lib/ui'

// 44px tall, so each policy link is a full phone tap target.
const POLICY_LINK_CLASS = 'inline-flex min-h-11 items-center underline-offset-4 hover:underline'

interface TrustCardProps {
  readonly icon: LucideIcon
  readonly title: string
  readonly children: React.ReactNode
}

function TrustCard({ icon: Icon, title, children }: TrustCardProps): React.JSX.Element {
  return (
    <div className="border-border bg-surface grid gap-4 rounded-lg border p-6 md:grid-cols-[14rem_1fr] md:gap-8">
      <h3 className="text-foreground flex items-center gap-3 self-start font-semibold">
        <Icon className="text-accent-text size-4 shrink-0" aria-hidden="true" />
        {title}
      </h3>
      <div className="text-muted-foreground space-y-4 text-sm leading-relaxed">{children}</div>
    </div>
  )
}

/**
 * The signed-out face of `/`. Google's OAuth brand review reads this page, so
 * every Google Calendar statement below must stay true to the code: the scopes
 * in `src/lib/google-calendar-scopes.ts`, the connect/disconnect actions in
 * `src/server/actions/google-calendar.ts`, the import in
 * `src/server/google-import/`, and the token encryption in
 * `src/lib/token-crypto.ts`. Change the copy when that code changes; the unit
 * test pins every sentence, so a redesign cannot reword one by accident.
 *
 * No `StaggerReveal`/`SplitText` here (nor on `/login`): their mount animations
 * reject with an unhandled `AbortError` when happy-dom cancels them on unmount,
 * which fails the unmocked render in the unit suite.
 */
export function PublicHome(): React.JSX.Element {
  return (
    <div className="bg-background flex min-h-dvh flex-col">
      <header className="border-border border-b">
        <div className="mx-auto flex h-14 w-full max-w-5xl items-center justify-between px-4 sm:px-6">
          <BrandCrest className="text-accent-text size-6" />
          <div className="flex items-center gap-2">
            <AppThemeToggle />
            <Button asChild variant="outline">
              <Link href="/login">Sign in</Link>
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-16 px-4 py-12 sm:px-6 lg:py-20">
        <div className="grid items-center gap-12 lg:grid-cols-2">
          <div className="flex flex-col items-start gap-6">
            <div className="space-y-2">
              <h1 className="text-foreground text-5xl font-semibold tracking-tight sm:text-6xl">
                Cybond
              </h1>
              <p className="text-foreground text-2xl tracking-tight">Bond to what matters.</p>
            </div>
            <p className="text-muted-foreground leading-relaxed">
              Cybond is a week calendar for the habits you want to keep up. Give each habit a weekly
              target, put single or repeating events on your calendar, show friends your week at the
              level of detail you choose, and ask Cy, the built-in assistant, to propose events that
              you approve before they are added.
            </p>
            <Button asChild size="lg" className="w-full sm:w-auto">
              <Link href="/login">Continue with Google</Link>
            </Button>
          </div>
          <WeekPreview />
        </div>

        <section aria-labelledby="google-calendar-use" className="space-y-4">
          <h2 id="google-calendar-use" className="text-foreground text-xl font-semibold">
            How Cybond uses your Google Calendar
          </h2>
          <TrustCard icon={UserRound} title="Sign-in only">
            <p>
              Signing in with Google asks only for your name, email address and profile image. It
              never asks for access to your calendar.
            </p>
          </TrustCard>
          <TrustCard icon={CalendarSync} title="Optional connect">
            <p>
              Connecting Google Calendar is optional and separate from sign-in. You start it
              yourself, from Settings or when Cy needs it to add an event, and Google asks for your
              consent again, for this permission:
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
              Importing events from Google Calendar is a further option you turn on in Settings. It
              asks for two more permissions, both read-only:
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
          <TrustCard icon={LockKeyhole} title="Encrypted tokens">
            <p>
              The tokens Google issues for this connection are encrypted at rest. Your Google
              Calendar data is not sold and not used for advertising.
            </p>
            <p>
              You can disconnect any time from Settings. Disconnecting revokes the grant at Google,
              deletes the stored tokens and stops the import, and you choose whether to keep the
              imported events or remove the upcoming ones. The Privacy page linked below has the
              details.
            </p>
          </TrustCard>
        </section>
      </main>

      <footer className="border-border border-t">
        <p className="text-muted-foreground mx-auto flex w-full max-w-5xl items-center gap-4 px-4 py-2 text-sm sm:px-6">
          <Link href="/privacy" className={POLICY_LINK_CLASS}>
            Privacy
          </Link>
          <Link href="/terms" className={POLICY_LINK_CLASS}>
            Terms
          </Link>
        </p>
      </footer>
    </div>
  )
}
