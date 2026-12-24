import { CalendarDays } from 'lucide-react'
import Link from 'next/link'

import { MagneticButton } from '@/lib/ui'

const LINK_CLASS = 'underline-offset-4 hover:underline'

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
    <main className="bg-background min-h-dvh px-4 py-16">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-10">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="bg-accent-subtle flex h-12 w-12 items-center justify-center rounded-full">
            <CalendarDays className="text-accent h-6 w-6" aria-hidden="true" />
          </div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">Cybond</h1>
          <p className="text-muted-foreground text-sm">Bond to what matters.</p>
        </div>

        <p className="text-foreground leading-relaxed">
          Cybond is a week calendar for the habits you want to keep up. Give each habit a weekly
          target, put single or repeating events on your calendar, show friends your week at the
          level of detail you choose, and ask Cy, the built-in assistant, to propose events that you
          approve before they are added.
        </p>

        <MagneticButton asChild variant="outline" size="lg" className="self-center">
          <Link href="/login">Sign in with Google</Link>
        </MagneticButton>

        <section className="text-muted-foreground space-y-4 leading-relaxed">
          <h2 className="text-foreground text-xl font-semibold">
            How Cybond uses your Google Calendar
          </h2>
          <p>
            Signing in with Google asks only for your name, email address and profile image. It
            never asks for access to your calendar.
          </p>
          <p>
            Connecting Google Calendar is optional and separate from sign-in. You start it yourself,
            from Settings or when Cy needs it to add an event, and Google asks for your consent
            again, for this permission:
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
              <strong className="text-foreground">View events on all your calendars</strong> — used
              to read the events of the calendars you pick.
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
          <p>
            The tokens Google issues for this connection are encrypted at rest. Your Google Calendar
            data is not sold and not used for advertising.
          </p>
          <p>
            You can disconnect any time from Settings. Disconnecting deletes the stored tokens,
            revokes the grant at Google unless another Cybond account still has the same Google
            account&apos;s calendar connected, and stops the import, and you choose whether to keep
            the imported events or remove the upcoming ones. The Privacy page linked below has the
            details.
          </p>
        </section>

        <p className="text-muted-foreground flex items-center justify-center gap-4 text-sm">
          <Link href="/privacy" className={LINK_CLASS}>
            Privacy
          </Link>
          <Link href="/terms" className={LINK_CLASS}>
            Terms
          </Link>
        </p>
      </div>
    </main>
  )
}
