import Link from 'next/link'
import { TriangleAlert } from 'lucide-react'

/** Google Calendar stopped working for this person (cybond-specs#63): a row of its own over the calendar until they act. */
export function ReconnectNotice(): React.JSX.Element {
  return (
    <div className="mb-4 flex">
      <p className="text-muted-foreground flex items-start gap-2 text-sm">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          Google Calendar stopped working. Reconnect it in{' '}
          <Link
            href="/settings?from=calendar#integrations"
            className="text-foreground font-medium underline underline-offset-4"
          >
            Settings
          </Link>
          .
        </span>
      </p>
    </div>
  )
}
