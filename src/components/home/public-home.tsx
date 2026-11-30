import { CalendarDays } from 'lucide-react'
import Link from 'next/link'

import { MagneticButton } from '@/lib/ui'

const LINK_CLASS = 'underline-offset-4 hover:underline'

/**
 * The signed-out face of `/`. Google's OAuth brand review reads this page, so
 * every Google Calendar statement below must stay true to the code: the scopes
 * in `src/lib/google-calendar-scopes.ts`, the connect/disconnect actions in
 * `src/server/actions/google-calendar.ts`, and the token encryption in
 * `src/lib/token-crypto.ts`. Change the copy when that code changes.
 *
 * No `StaggerReveal`/`SplitText` here, unlike `/login`: their mount animations
 * reject with an unhandled `AbortError` when happy-dom cancels them on unmount,
 * which fails the unmocked render in the unit suite.
 */
export function PublicHome(): React.JSX.Element {
  return (
    <main className="bg-background min-h-screen px-4 py-16">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-10">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="bg-accent-subtle flex h-12 w-12 items-center justify-center rounded-full">
            <CalendarDays className="text-accent h-6 w-6" aria-hidden="true" />
          </div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">Cybond</h1>
          <p className="text-muted-foreground text-sm">Bond to what matters.</p>
        </div>

        <p className="text-foreground leading-relaxed">
          Cybond is a week calendar for the activities you want to keep up. Give each activity a
          weekly target, put single or repeating events on your calendar, show friends your week at
          the level of detail you choose, and ask Cy, the built-in assistant, to propose events that
          you approve before they are added.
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
            again, for one permission:
          </p>
          <ul className="list-disc space-y-3 pl-5">
            <li>
              <strong className="text-foreground">
                See, create, change, and delete events on Google calendars you own
              </strong>{' '}
              — used to add an event to your primary Google Calendar when you accept a time Cy
              suggests. Cybond does not copy your Google Calendar events into its own database.
            </li>
          </ul>
          <p>
            The tokens Google issues for this connection are encrypted at rest. Your Google Calendar
            data is not sold and not used for advertising.
          </p>
          <p>
            You can disconnect any time from Settings. Disconnecting revokes the grant at Google and
            deletes the stored tokens.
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
