'use client'
import * as React from 'react'
import { useId, useOptimistic, useState, useTransition } from 'react'
import { unstable_rethrow, useRouter } from 'next/navigation'
import { Button, Checkbox } from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import {
  canImportCalendar,
  hasImportChanges,
  importSummaryText,
  SYNC_LEASE_EXPIRED_ERROR,
  syncTallyText,
  type GoogleImportDone,
  type GoogleImportRefusal,
  type ImportCalendarView,
} from '@/lib/google-import'
import { PROVIDER_NAMES, type CalendarProvider } from '@/lib/calendar-provider'
import { connectGoogleCalendarImport } from '@/server/actions/google-calendar'
import {
  refreshGoogleImportCalendars,
  refreshOutlookImportCalendars,
  restoreGoogleImport,
  setGoogleImportCalendarSelected,
  syncGoogleImportNow,
} from '@/server/actions/google-import'
import { SettingsSection } from './settings-section'
import { noticeActionError } from '@/lib/action-error-notice'

// Settings → Import from Google Calendar (cybond-specs#44 slice 3b), and the same
// section for Outlook (cybond-specs#62). Each is shown only while its provider's
// calendar is connected. Every control saves on its own,
// outside the sticky Save, and refreshes the page after. The actions' own
// `error` strings are fixed copy; a thrown failure reads as GENERIC_ERROR.

const SECTION_IDS: Readonly<Record<CalendarProvider, string>> = {
  google: 'google-import',
  outlook: 'outlook-import',
}
const REFRESH_ACTIONS: Readonly<
  Record<CalendarProvider, () => ReturnType<typeof refreshGoogleImportCalendars>>
> = {
  google: refreshGoogleImportCalendars,
  outlook: refreshOutlookImportCalendars,
}
/** Only Google asks for its import permission after the connection. */
const RETURN_TO = `/settings#${SECTION_IDS.google}`
const GENERIC_ERROR = 'Something went wrong. Try again.'
const FREE_BUSY_NOTE = "Shows only free and busy times, so its events can't be imported."
/** A calendar the person only reads (subscribed, holidays, someone else's): pickable, not advised. */
const READ_ONLY_NOTE = 'Not recommended: read-only, its events are changed elsewhere'
const FAILED_NOTE = 'The last sync failed. Try Sync now.'
/** A run that outlived its lease (#407): its batch rolled back, so nothing was saved. */
const TIMED_OUT_NOTE = 'The last sync ran out of time and saved nothing. Try Sync now.'

interface GoogleImportSectionProps {
  readonly provider?: CalendarProvider
  /** The grant holds what the import reads with (Outlook's always does). */
  readonly importAllowed: boolean
  readonly calendars: readonly ImportCalendarView[]
  /** The viewer's IANA zone, for the last sync time. */
  readonly timeZone: string
  readonly use24h: boolean
}

interface Clock {
  readonly timeZone: string
  readonly use24h: boolean
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/** Intl puts narrow no-break spaces before AM/PM; plain spaces read and match the same. */
function formatSyncedAt(date: Date, { timeZone, use24h }: Clock): string {
  return date
    .toLocaleString('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: use24h ? 'h23' : 'h12',
    })
    .replace(/\s/g, ' ')
}

function calendarNote(calendar: ImportCalendarView, clock: Clock): string {
  if (!canImportCalendar(calendar.accessRole)) return FREE_BUSY_NOTE
  const parts = calendar.isPrimary ? ['Primary'] : []
  if (calendar.accessRole === 'reader') parts.push(READ_ONLY_NOTE)
  if (calendar.lastError) {
    parts.push(calendar.lastError === SYNC_LEASE_EXPIRED_ERROR ? TIMED_OUT_NOTE : FAILED_NOTE)
  } else if (calendar.lastSyncedAt) {
    parts.push(`Checked ${formatSyncedAt(calendar.lastSyncedAt, clock)}`)
    const summary = calendar.lastSummary
    if (summary) {
      // The stored counts are the last change, not the last run (#413). A row stored
      // before `changedAt` existed, or one whose change was the last check, shows its
      // counts with no time.
      const text = importSummaryText(summary)
      const changedAt =
        hasImportChanges(summary) && summary.changedAt ? new Date(summary.changedAt) : null
      const earlier = changedAt !== null && changedAt.getTime() !== calendar.lastSyncedAt.getTime()
      parts.push(earlier ? `Last change ${formatSyncedAt(changedAt, clock)}: ${text}` : text)
    }
  } else {
    parts.push(calendar.selected ? 'Not synced yet' : 'Not imported')
  }
  return parts.join(' · ')
}

export function GoogleImportSection({
  provider = 'google',
  importAllowed,
  calendars,
  timeZone,
  use24h,
}: GoogleImportSectionProps): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [message, setMessage] = useState('')
  const clock: Clock = { timeZone, use24h }
  const name = PROVIDER_NAMES[provider]

  /**
   * Runs one action, shows what it says, and refreshes the page either way.
   * A failure with a notice of its own (an older build, an ended session) shows
   * only that: nothing ran, the status line keeps what it said, and nothing
   * refreshes, since from an older build's tab a refresh reloads the page.
   */
  function run<T>(
    action: () => Promise<GoogleImportDone<T> | GoogleImportRefusal>,
    success: (data: T) => string,
  ): void {
    startTransition(async () => {
      let next: string
      try {
        const result = await action()
        next = 'error' in result ? result.error : success(result.data)
      } catch (error) {
        if (noticeActionError(error)) return
        next = GENERIC_ERROR
      }
      setMessage(next)
      router.refresh()
    })
  }

  function allowImport(): void {
    startTransition(async () => {
      try {
        await connectGoogleCalendarImport(RETURN_TO)
      } catch (err) {
        // Success is a redirect to Google, which arrives as a rejection that
        // Next must handle; only a real failure reaches the status line.
        unstable_rethrow(err)
        if (!noticeActionError(err)) setMessage(GENERIC_ERROR)
      }
    })
  }

  function refreshList(): void {
    run(
      REFRESH_ACTIONS[provider],
      ({ calendars }) => `Found ${plural(calendars, 'calendar', 'calendars')}.`,
    )
  }

  return (
    <SettingsSection
      id={SECTION_IDS[provider]}
      title={`Import from ${name} Calendar`}
      description={`Events from the calendars you pick appear in Cybond and follow their changes in ${name}.`}
    >
      {!importAllowed ? (
        <Row
          label="Calendar import"
          description="Google asks you to let Cybond read your calendars and their events."
          trailing={
            <Button onClick={allowImport} disabled={isPending}>
              Allow import
            </Button>
          }
        />
      ) : calendars.length === 0 ? (
        <Row
          label="Your calendars"
          description={`Load the list of your ${name} calendars to pick what to import.`}
          trailing={
            <Button onClick={refreshList} disabled={isPending}>
              Load calendars
            </Button>
          }
        />
      ) : (
        <>
          <ul aria-label={`${name} calendars`} className="divide-border divide-y">
            {calendars.map((calendar) => (
              <CalendarRow
                key={calendar.calendarId}
                calendar={calendar}
                note={calendarNote(calendar, clock)}
                busy={isPending}
                onSelect={(selected) =>
                  run(
                    () =>
                      setGoogleImportCalendarSelected({
                        calendarId: calendar.calendarId,
                        selected,
                      }),
                    () => '',
                  )
                }
                onRestore={() =>
                  run(
                    () => restoreGoogleImport({ calendarId: calendar.calendarId }),
                    () => `Events removed from ${calendar.summary} come back at the next sync.`,
                  )
                }
              />
            ))}
          </ul>
          <div className="flex flex-wrap gap-2 pt-2">
            <Button variant="outline" onClick={refreshList} disabled={isPending}>
              Refresh list
            </Button>
            <Button onClick={() => run(syncGoogleImportNow, syncTallyText)} disabled={isPending}>
              Sync now
            </Button>
          </div>
        </>
      )}
      <p role="status" className="text-muted-foreground min-h-5 pt-1 text-sm">
        {message}
      </p>
    </SettingsSection>
  )
}

interface CalendarRowProps {
  readonly calendar: ImportCalendarView
  readonly note: string
  readonly busy: boolean
  readonly onSelect: (selected: boolean) => void
  readonly onRestore: () => void
}

function CalendarRow({
  calendar,
  note,
  busy,
  onSelect,
  onRestore,
}: CalendarRowProps): React.JSX.Element {
  const id = useId()
  const noteId = `${id}-note`
  // Ticks at once; the refreshed page then shows what was saved.
  const [selected, setSelected] = useOptimistic(calendar.selected)
  return (
    <li>
      <Row
        label={calendar.summary}
        htmlFor={id}
        description={note}
        descriptionId={noteId}
        leading={
          <Checkbox
            id={id}
            aria-describedby={noteId}
            checked={selected}
            disabled={busy || !canImportCalendar(calendar.accessRole)}
            onCheckedChange={(next) => {
              const value = next === true
              React.startTransition(() => setSelected(value))
              onSelect(value)
            }}
          />
        }
        trailing={
          calendar.lastSyncedAt ? (
            <Button
              variant="ghost"
              size="sm"
              className="min-h-11"
              onClick={onRestore}
              disabled={busy}
              aria-label={`Restore removed events from ${calendar.summary}`}
            >
              Restore
            </Button>
          ) : null
        }
      />
    </li>
  )
}
