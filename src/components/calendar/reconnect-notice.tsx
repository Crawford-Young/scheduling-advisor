import Link from 'next/link'
import { TriangleAlert } from 'lucide-react'
import { PROVIDER_NAMES, type CalendarProvider } from '@/lib/calendar-provider'

interface ReconnectNoticeProps {
  readonly provider: CalendarProvider
}

/** Cybond lost or dropped this person's grant for a calendar (cybond-specs#63): a row of its own over the calendar until they act. */
export function ReconnectNotice({ provider }: ReconnectNoticeProps): React.JSX.Element {
  return (
    <div className="mb-4 flex">
      <p className="text-muted-foreground flex items-start gap-2 text-sm">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          Cybond no longer has access to {PROVIDER_NAMES[provider]} Calendar. Reconnect or
          disconnect it in{' '}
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
