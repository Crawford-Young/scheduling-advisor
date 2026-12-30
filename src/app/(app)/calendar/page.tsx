import type { Metadata } from 'next'
import * as React from 'react'
import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirectToLoginAt } from '@/server/login-redirect'
import { getUserEvents } from '@/server/queries/events'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getPendingFirstRun } from '@/server/queries/first-run'
import { getCalendarConnection } from '@/server/queries/google-calendar-connection'
import { getTokenBalance } from '@/server/queries/tokens'
import { getGrantedSignupDeal } from '@/server/promotions'
import { getDayReflection, type DayViewer } from '@/server/queries/day-reflection'
import { getKnownViewerTimeZone } from '@/server/viewer-zone'
import { getMyTemplates } from '@/server/queries/event-templates'
import { getMyGearNames } from '@/server/queries/gear'
import { getSeriesForUser } from '@/server/queries/series'
import { saveEventAsTemplate } from '@/server/actions/event-templates'
import { safeDeleteExpiredEvents } from '@/server/actions/event-ttl'
import { safeGenerateEvents } from '@/server/actions/event-generation'
import { syncAfterRead } from '@/server/google-import/on-read'
import { importedColors, importedTargets } from '@/server/google-import/links'
import { getKeepPrivateOffers } from '@/server/queries/keep-private'
import { eventFollowsGoogle, importedEventColor } from '@/lib/google-import'
import { ReconnectNotice } from '@/components/calendar/reconnect-notice'
import { CalendarClient } from '@/components/calendar/calendar-client'
import { CheckInPrompt } from '@/components/calendar/check-in-prompt'
import { FocusSearchedEvent } from '@/components/search/focus-searched-event'
import { logger } from '@/lib/logger'
import { getDayNote } from '@/server/queries/day-ratings'
import { FirstRun } from '@/components/first-run/first-run'
import { answerableEvents, isDayCheckedIn, type DayReflection } from '@/lib/day-check-in'
import {
  DEFAULT_WAKE_MINUTES,
  DEFAULT_SLEEP_MINUTES,
  calendarDayWindows,
} from '@/lib/calendar-windows'
import { asleepRowsByWidth } from '@/lib/calendar-asleep-rows'
import { FALLBACK_TIME_ZONE } from '@/lib/viewer-time-zone'
import { parseWeekParam } from '@/lib/calendar-week-param'
import { parseViewParam } from '@/lib/calendar-view'
import { buildSessionSummaries } from '@/lib/session-plan-format'
import { buildDetailViews } from '@/lib/detail-views'
import { buildSeriesLinks } from '@/lib/series-pattern-words'
import { menuTemplates } from '@/lib/event-templates'
import { officialTemplate } from '@/lib/official-templates'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'

export const metadata: Metadata = { title: 'Calendar | Cybond' }

const MINUTES_PER_HOUR = 60

/**
 * Seconds this page's function may run (#407 review), pinned rather than left
 * to the platform's default: its render and the `after()` Google sync it
 * schedules die this long after the request starts, so the sync's leases end at
 * that deadline. A literal, since Next reads it statically.
 */
export const maxDuration = 60

/** The names of the session user's gear. A failed read marks no template. */
async function ownGearNames(): Promise<string[]> {
  try {
    return await getMyGearNames()
  } catch (error) {
    logger.error({ error }, 'calendar gear read failed')
    return []
  }
}

/**
 * The evening card is optional: a failed day read drops the card, never the page.
 * The viewer is passed in, so the read repeats neither the auth nor the zone lookup.
 */
async function readReflection(viewer: DayViewer): Promise<DayReflection | null> {
  try {
    return await getDayReflection(viewer)
  } catch (error) {
    logger.error({ error }, 'calendar day reflection read failed')
    return null
  }
}

/** The day the evening card is for, and that day's private note. */
interface PromptDay {
  readonly reflection: DayReflection
  readonly checkedIn: boolean
  readonly note: string | null
}

/**
 * The day read, then its note only when the card can show (#280): an event left
 * to answer and the day not yet checked in. Run beside the page's other reads,
 * the note waits on the day read alone. A failed note read drops the card too,
 * since a blank note field could save over the note it failed to show.
 */
async function readPromptDay(viewer: DayViewer): Promise<PromptDay | null> {
  const reflection = await readReflection(viewer)
  if (reflection === null) return null
  const answerable = answerableEvents(reflection)
  if (answerable.length === 0) return null
  if (isDayCheckedIn(answerable)) return { reflection, checkedIn: true, note: null }
  try {
    return { reflection, checkedIn: false, note: await getDayNote(reflection.date) }
  } catch (error) {
    logger.error({ error }, 'calendar day note read failed')
    return null
  }
}

interface CalendarPageProps {
  readonly searchParams: Promise<{
    view?: string
    date?: string
    week?: string
    /** An official template's key, from Use on /templates/browse. */
    template?: string | string[]
    /** The id of an event to open, from Move on a session page. */
    event?: string | string[]
  }>
}

export default async function CalendarPage({
  searchParams,
}: CalendarPageProps): Promise<React.JSX.Element> {
  // The after() sync's deadline counts from here, as maxDuration does (#407 review).
  const startedMs = new Date().getTime()
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/calendar')
  const userId = session.user.id

  // cybond-specs#16: a new user with no events gets the first run in place of
  // an empty calendar (it carries its own h1); nothing to sweep or read yet.
  // Cy needs tokens, so its start option depends on the session user's balance.
  // The signup deal the account was given (cybond-specs#21) is named on the start step.
  const prefs = await getCalendarPrefs()
  const firstRun = await getPendingFirstRun()
  if (firstRun !== null) {
    const [connection, balance, signupDeal] = await Promise.all([
      getCalendarConnection(userId),
      getTokenBalance(userId),
      getGrantedSignupDeal(userId),
    ])
    return (
      <ViewTransition enter="reveal-enter" default="none">
        {connection === 'reconnect_needed' && (
          <div className="mx-auto w-full max-w-md">
            <ReconnectNotice />
          </div>
        )}
        <FirstRun
          profile={firstRun}
          wakeMinutes={prefs?.workingHoursStart ?? DEFAULT_WAKE_MINUTES}
          sleepMinutes={prefs?.workingHoursEnd ?? DEFAULT_SLEEP_MINUTES}
          use24h={prefs?.use24h ?? false}
          calendarConnected={connection === 'connected'}
          defaultVisibility={prefs?.defaultVisibility ?? 'private'}
          shareDetailsByDefault={prefs?.shareDetailsByDefault ?? false}
          hasTokens={balance > 0}
          signupDeal={signupDeal}
        />
      </ViewTransition>
    )
  }

  const params = await searchParams
  // Only an explicit ?view= and ?date= (or a legacy ?week=, which older links
  // carry) are decided here. "Today" depends on the viewer's zone, which the
  // server cannot know (issue #98), and the default view on the device, so
  // without them the browser picks (CalendarNavigator). Every event is
  // fetched anyway.
  const view = parseViewParam(params.view)
  const date = parseWeekParam(params.date) ?? parseWeekParam(params.week)

  // Prefs are minutes-since-midnight; CalendarClient still consumes whole hours.
  // Convert at this boundary until the calendar grid becomes minute-aware.
  const wakeMinutes = prefs?.workingHoursStart ?? DEFAULT_WAKE_MINUTES
  const sleepMinutes = prefs?.workingHoursEnd ?? DEFAULT_SLEEP_MINUTES
  const wakeHour = Math.floor(wakeMinutes / MINUTES_PER_HOUR)
  const sleepHour = Math.ceil(sleepMinutes / MINUTES_PER_HOUR)

  // Fractional HOURS for the library's dayWindows — the same helper the
  // route's loading skeleton uses, so both size the grid alike.
  const dayWindows = calendarDayWindows(prefs)

  // TTL sweep, then the sliding-window generation sweep (both read-path safe),
  // BEFORE reading events so the fresh window is visible on this render.
  await safeDeleteExpiredEvents()
  await safeGenerateEvents()

  // Today's day check-in (the read /check-in makes) decides whether the
  // evening prompt can show at all; the browser decides when (CheckInPrompt).
  // My templates (cybond-specs#31) feed both calendar dialogs; slice 1 offers
  // them nowhere else, the first run included. The session user's import
  // links (#444) stay here: each event gets one boolean from them, and its
  // Google calendar's colour (#674 C), the owner's own page only. The
  // session user's own series give each occurrence its "Repeats · …" line
  // (cybond-specs#46): only the words, the link, whether a weekday has its
  // own fields, the series' zone, its rule days and what it shares (its blocks
  // by id, no content) reach the client. So does, per event, whether the
  // dialog offers "Keep private" (the session user's own choices).
  const now = new Date()
  const knownTimeZone = await getKnownViewerTimeZone()
  const timeZone = knownTimeZone ?? FALLBACK_TIME_ZONE
  const [dbEvents, promptDay, myTemplates, imported, colors, series, connection, keepOffers] =
    await Promise.all([
      getUserEvents(),
      readPromptDay({ userId, timeZone, use24h: prefs?.use24h ?? false }),
      getMyTemplates().then((templates) => menuTemplates(templates, ownGearNames)),
      importedTargets(userId, now),
      importedColors(userId),
      getSeriesForUser(userId),
      getCalendarConnection(userId),
      getKeepPrivateOffers(userId),
    ])
  const seriesInfo = buildSeriesLinks(
    series.map((s) => ({ ...s, details: parseStoredDetails(s.details, 'series') })),
    { use24h: prefs?.use24h ?? false },
  )
  const dayEventIds = new Set(promptDay?.reflection.events.map((e) => e.id))
  // The card's clock reads every answerable event of the day, grid or not: an
  // event with no end time (unschedulable, so absent from the grid) ends at its start.
  const promptEvents = dbEvents
    .filter((e) => e.startAt !== null && dayEventIds.has(e.id))
    .map((e) => ({ start: e.startAt!.toISOString(), end: (e.endAt ?? e.startAt!).toISOString() }))

  // cybond-specs#44: the stored rows are served now; a Google import over an
  // hour old syncs after the response (`after()`), never awaited here. Scheduled
  // after the page's last request-scoped read (auth, cookies): once the request
  // closes, `after()` flips this render to the "after" phase and any later
  // headers()/cookies() read in it throws (#676).
  syncAfterRead(userId, { startedMs, maxDurationS: maxDuration })

  // Only timed events render on the grid; a null startAt/endAt is unschedulable.
  // Each event's details are validated once here (an invalid list is reported
  // and reads as empty), then feed the summaries, the popover views and the
  // edit dialog's seed.
  const timedEvents = dbEvents
    .filter((e) => e.startAt !== null && e.endAt !== null)
    .map((e) => ({ ...e, details: parseStoredDetails(e.details, 'event') }))
  // Event id → the plan's exercises in one line, for the chip and its popover,
  // from the event's own exercise block only (no series fallback). The owner's
  // page alone builds it (`tests/unit/session-line-privacy.test.ts`).
  const sessionSummaries = buildSessionSummaries(timedEvents)
  // Event id → read-only note/checklist/link views for the chip popover.
  const detailViews = buildDetailViews(timedEvents)
  const events = timedEvents.map((e) => {
    const colorHex = importedEventColor(e, colors)
    return {
      id: e.id,
      title: e.title,
      start: e.startAt!.toISOString(),
      end: e.endAt!.toISOString(),
      color: e.color ?? null,
      allDay: e.allDay,
      location: e.location ?? null,
      description: e.description ?? null,
      status: e.status,
      fixed: e.fixed,
      // A series occurrence asks "This event / All in series" (cybond-specs#26).
      seriesId: e.seriesId,
      seriesSlot: e.seriesSlot,
      visibility: e.visibility,
      locationVisible: e.locationVisible,
      descriptionVisible: e.descriptionVisible,
      details: e.details,
      tracked: e.tracked,
      // A plain integer column, zod-validated at write time to one of the offered
      // lead times; the dialog contract narrows it to that union.
      remindMinutesBefore: e.remindMinutesBefore as RemindMinutesBefore | null,
      // A Google change would rewrite it while it is not fixed (#444).
      imported: eventFollowsGoogle(e, imported, now),
      // Written through its own link, not by a series rebuild: the dialog's
      // one-off note, not the occurrence one.
      importLinked: imported.eventIds.has(e.id),
      // Its Google calendar's colour, only on an imported event the person has
      // not given a colour of their own (#674 C); absent otherwise.
      ...(colorHex === null ? {} : { colorHex }),
      ...(keepOffers.has(e.id) ? { offerKeepPrivate: true } : {}),
    }
  })

  // Matched against the session user's own rows only, so an id that is unknown,
  // someone else's or fixed opens the day and says nothing about it.
  const openEventId = events.find((e) => e.id === params.event && !e.fixed)?.id

  // Until the browser has written the `tz` cookie the zone is a guess, and rows worked
  // out in another zone would resize the calendar as it mounts: the skeleton gets none.
  const asleepRows =
    knownTimeZone === null
      ? undefined
      : asleepRowsByWidth({ events, view, date, dayWindows, timeZone: knownTimeZone, now })

  return (
    <ViewTransition enter="reveal-enter" default="none">
      {/* A column at least the scroller's height: Month grows into it
          (cybond-specs#25); the other views keep their own height. */}
      <div className="flex min-h-full flex-col space-y-6">
        <h1 className="sr-only">Calendar</h1>
        <FocusSearchedEvent use24h={prefs?.use24h ?? false} />
        {/* Mounts only with an event to answer; the day's rating rides along on
            the card but never mounts it on its own (cybond-specs#34). */}
        {promptDay !== null && (
          <CheckInPrompt
            userId={userId}
            timeZone={timeZone}
            events={promptEvents}
            checkedIn={promptDay.checkedIn}
            date={promptDay.reflection.date}
            rating={promptDay.reflection.rating}
            note={promptDay.note}
          />
        )}
        {connection === 'reconnect_needed' && <ReconnectNotice />}
        <CalendarClient
          view={view}
          date={date}
          events={events}
          wakeHour={wakeHour}
          sleepHour={sleepHour}
          dayWindows={dayWindows}
          asleepRows={asleepRows}
          use24h={prefs?.use24h ?? false}
          defaultVisibility={prefs?.defaultVisibility ?? 'private'}
          shareDetailsByDefault={prefs?.shareDetailsByDefault ?? false}
          calendarConnected={connection !== 'not_connected'}
          sessionSummaries={sessionSummaries}
          detailViews={detailViews}
          seriesInfo={seriesInfo}
          newEventTemplateKey={officialTemplate(params.template)?.key}
          openEventId={openEventId}
          myTemplates={myTemplates}
          saveEventAsTemplate={saveEventAsTemplate}
        />
      </div>
    </ViewTransition>
  )
}
