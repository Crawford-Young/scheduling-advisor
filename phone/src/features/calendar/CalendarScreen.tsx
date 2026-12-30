import { useCallback, useMemo, useRef, useState, type ReactElement } from 'react'
import { AccessibilityInfo, RefreshControl, useWindowDimensions, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Announced } from '@/components/Announced'
import { datesFor, rangeLabel, stepDate, type CalendarViewName } from '@/pure/calendar'
import { showsCounts } from '@/pure/calendar-agenda'
import { partsByDay } from '@/pure/calendar-parts'
import { weekDates } from '@/pure/days'
import type { Slot } from '@/pure/event-times'
import type { ScheduleEvent } from '@/pure/types'
import { useTheme } from '@/theme/useTheme'
import { Agenda } from './Agenda'
import { AllDayRow } from './AllDayRow'
import { CalendarHeader } from './CalendarHeader'
import { DayHeader } from './DayHeader'
import { Notices } from './Notices'
import { Sign } from './Sign'
import { gutterOf, SIZES } from './sizes'
import { Loading, LoadFailed } from './states'
import { TimeGrid } from './TimeGrid'
import type { CalendarProps } from './types'
import { UnsureNotice } from './UnsureNotice'
import { useSwipe } from './useSwipe'
import { ViewSwitch } from './ViewSwitch'

const NO_EVENTS: readonly ScheduleEvent[] = []
const AGENDA_SKELETON_INSET = 16

/** The person's calendar: Day, 3 days, Week and Agenda. */
export function CalendarScreen(props: CalendarProps): ReactElement {
  const { view, onViewChange, date, onDateChange, range, today, nowMs, timeZone, use24h } = props
  const { habits, olderHabits, demo = false, proposed, onAdd, onPickDate, onDrop } = props
  const { isLocked, sign, unsure } = props
  const insets = useSafeAreaInsets()
  const { color } = useTheme()
  const { fontScale } = useWindowDimensions()
  // Kept here, so that a change of view or of date finds the same hour again.
  const placeRef = useRef<number | null>(null)
  const [openings, setOpenings] = useState(0)

  const ready = range.status === 'ready'
  const events = ready ? range.events : NO_EVENTS
  const days = useMemo(
    () => partsByDay(events, datesFor(view, date), timeZone),
    [events, view, date, timeZone],
  )
  const empty = ready && days.every((day) => day.allDay.length + day.timed.length === 0)

  const goTo = useCallback(
    (next: string, nextView: CalendarViewName): void => {
      // The header names only the month, so a screen reader needs to hear what came up.
      AccessibilityInfo.announceForAccessibility(rangeLabel(datesFor(nextView, next)))
      onDateChange(next)
      if (nextView !== view) onViewChange(nextView)
    },
    [view, onDateChange, onViewChange],
  )
  const step = useCallback(
    (direction: 1 | -1) => goTo(stepDate(view, date, direction), view),
    [goTo, view, date],
  )
  const { handlers: swipeHandlers, press } = useSwipe(step)
  const { onOpenEvent: openEvent, onAddAt: addAt } = props
  const onOpenEvent = useCallback(
    (event: ScheduleEvent) => press(() => openEvent(event)),
    [press, openEvent],
  )
  const onAddAt = useCallback((slot: Slot) => press(() => addAt(slot)), [press, addAt])

  function goToToday(): void {
    placeRef.current = null
    setOpenings((count) => count + 1)
    goTo(today, view)
  }

  const refreshControl = (
    <RefreshControl
      refreshing={range.refreshing}
      onRefresh={range.refresh}
      tintColor={color('muted-foreground')}
      colors={[color('accent-text')]}
      progressBackgroundColor={color('surface-raised')}
    />
  )

  function agenda(): ReactElement {
    if (!ready) {
      return (
        <View className="flex-1">
          <Loading gutter={AGENDA_SKELETON_INSET} />
        </View>
      )
    }
    return (
      <Agenda
        key={`${date} ${openings}`}
        days={days}
        today={today}
        nowMs={nowMs}
        timeZone={timeZone}
        use24h={use24h}
        habits={habits}
        refreshControl={refreshControl}
        onOpenEvent={onOpenEvent}
      />
    )
  }

  function grid(name: Exclude<CalendarViewName, 'agenda'>): ReactElement {
    const sizes = SIZES[name]
    const gutter = gutterOf(sizes, fontScale)
    return (
      <>
        <AllDayRow
          days={days}
          sizes={sizes}
          gutter={gutter}
          timeZone={timeZone}
          use24h={use24h}
          onOpenEvent={onOpenEvent}
        />
        <View className="flex-1">
          <TimeGrid
            key={name}
            days={days}
            ready={ready}
            sizes={sizes}
            gutter={gutter}
            today={today}
            nowMs={nowMs}
            timeZone={timeZone}
            use24h={use24h}
            placeRef={placeRef}
            openings={openings}
            refreshControl={refreshControl}
            onOpenEvent={onOpenEvent}
            onAddAt={onAddAt}
            onDrop={onDrop}
            isLocked={isLocked}
            proposed={proposed}
          />
          {ready ? null : <Loading gutter={gutter} />}
        </View>
      </>
    )
  }

  function dayHeader(name: Exclude<CalendarViewName, 'agenda'>): ReactElement {
    if (name === 'day') {
      return (
        <DayHeader
          dates={weekDates(date)}
          today={today}
          selected={date}
          gutter={0}
          endGap={0}
          onPress={(chosen) => goTo(chosen, 'day')}
        />
      )
    }
    return (
      <DayHeader
        dates={datesFor(name, date)}
        today={today}
        selected={null}
        gutter={gutterOf(SIZES[name], fontScale)}
        endGap={SIZES[name].endGap}
        onPress={(chosen) => goTo(chosen, 'day')}
      />
    )
  }

  function body(): ReactElement {
    if (range.status === 'error')
      return (
        <LoadFailed reason={range.stale === 'offline' ? 'offline' : 'failed'} retry={range.retry} />
      )
    return (
      <>
        {ready ? (
          <Notices
            range={range}
            empty={empty}
            olderHabits={olderHabits}
            showsCounts={
              view === 'agenda' && showsCounts(days, { today, timeZone, use24h, habits })
            }
            today={today}
            timeZone={timeZone}
            use24h={use24h}
          />
        ) : null}
        {view === 'agenda' ? agenda() : grid(view)}
      </>
    )
  }

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <CalendarHeader
        view={view}
        date={date}
        today={today}
        onPickDate={onPickDate}
        onStep={step}
        onToday={goToToday}
        onAdd={onAdd}
        demo={demo}
      />
      <ViewSwitch view={view} onViewChange={onViewChange} />
      <View testID="calendar-swipe" className="flex-1" {...swipeHandlers}>
        {view === 'agenda' ? <View className="h-2.5" /> : dayHeader(view)}
        {unsure === null ? null : <UnsureNotice {...unsure} />}
        {body()}
        {sign === null ? null : (
          <Sign edge="bottom">
            <Announced text={sign} className="font-sans-semibold text-sm text-foreground" />
          </Sign>
        )}
      </View>
    </View>
  )
}
