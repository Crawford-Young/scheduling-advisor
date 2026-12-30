import {
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  type ReactElement,
  type RefObject,
} from 'react'
import {
  ScrollView,
  Text,
  useWindowDimensions,
  View,
  type RefreshControlProps,
  type ScrollViewInstance,
} from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { hourLabel } from '@/pure/calendar'
import { MINUTES_PER_HOUR, openingMinute, type DayParts } from '@/pure/calendar-parts'
import { zonedTime } from '@/pure/days'
import { slotOf, type Slot } from '@/pure/event-times'
import type { ScheduleEvent } from '@/pure/types'
import { DayColumn } from './DayColumn'
import { DragLayer, DragTime } from './DragLayer'
import { ProposedLayer } from './ProposedLayer'
import { MAX_STRIP_SCALE, type GridSizes } from './sizes'
import type { Proposed } from './types'
import { useEventDrag, type DropEvent } from './useEventDrag'

const HOURS = Array.from({ length: 25 }, (_, hour) => hour)
const LAST_HOUR = 24
/** Above midnight and below the next one, so that the first hour is not cut off. */
const EDGE_ROOM = 14
const HOUR_LINE = 16
const SCROLL_EVENT_MS = 16
const FILL = { flex: 1 } as const
/** What stays in sight above an event that is being made: the sheet covers the rest. */
const PROPOSED_LEAD_MINUTES = 30

export interface TimeGridProps {
  readonly days: readonly DayParts[]
  /** Whether the events are there yet. */
  readonly ready: boolean
  readonly sizes: GridSizes
  readonly gutter: number
  readonly today: string
  readonly nowMs: number
  readonly timeZone: string
  readonly use24h: boolean
  /** The minute at the top of the grid. It outlives the grid; null asks for a fresh opening. */
  readonly placeRef: RefObject<number | null>
  /** Goes up when the grid has to open afresh. */
  readonly openings: number
  readonly refreshControl: ReactElement<RefreshControlProps>
  readonly onOpenEvent: (event: ScheduleEvent) => void
  /** A tap where no event is. */
  readonly onAddAt: (slot: Slot) => void
  /** Drawn, and scrolled to, while its form is open. */
  readonly proposed: Proposed | null
  /** An event was dragged to another time. Left out, events stay where they are. */
  readonly onDrop?: DropEvent
}

interface HoursProps {
  readonly sizes: GridSizes
  readonly gutter: number
  readonly use24h: boolean
}

function Hours({ sizes, gutter, use24h }: HoursProps): ReactElement {
  const { fontScale } = useWindowDimensions()
  const maxScale = Math.min(sizes.maxTextScale, MAX_STRIP_SCALE)
  const lineHeight = HOUR_LINE * Math.min(fontScale, maxScale)

  return (
    <View aria-hidden className="absolute inset-0" style={{ pointerEvents: 'none' }}>
      {HOURS.map((hour) => {
        const top = EDGE_ROOM + hour * sizes.hour
        return (
          <View key={hour}>
            <View
              className="absolute right-0 border-t border-border"
              style={{ top, left: gutter }}
            />
            {hour === LAST_HOUR ? null : (
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={maxScale}
                className="absolute left-0 pr-1.5 text-right font-sans text-muted-foreground"
                style={{
                  top: top - lineHeight / 2,
                  width: gutter,
                  fontSize: sizes.hourText,
                  lineHeight: HOUR_LINE,
                }}
              >
                {hourLabel(hour, use24h)}
              </Text>
            )}
          </View>
        )
      })}
    </View>
  )
}

/** The hours of one or more days. A new view mounts a new one, at the same place. */
export function TimeGrid(props: TimeGridProps): ReactElement {
  const { days, ready, sizes, gutter, today, nowMs, timeZone, use24h, openings } = props
  const { placeRef, refreshControl, onOpenEvent, onAddAt, proposed, onDrop } = props
  const { height: windowHeight } = useWindowDimensions()
  const scrollRef = useRef<ScrollViewInstance>(null)
  const now = zonedTime(nowMs, timeZone)
  const hasToday = days.some((day) => day.date === today)

  const contentHeight = LAST_HOUR * sizes.hour + 2 * EDGE_ROOM
  const { handle, moved, onGridLayout, onColumnsLayout, onTouchStart } = useEventDrag({
    days,
    hour: sizes.hour,
    timeZone,
    topRoom: EDGE_ROOM,
    contentHeight,
    placeRef,
    scrollRef,
    onDrop,
  })

  const held = moved.find((one) => one.held)
  const liftedKey = moved.map(({ event }) => event.id).join()
  const liftedIds = useMemo(() => new Set(liftedKey.split(',')), [liftedKey])

  function takePlace(): void {
    if (placeRef.current === null) return
    const y = (placeRef.current / MINUTES_PER_HOUR) * sizes.hour
    scrollRef.current?.scrollTo({ y, animated: false })
  }

  const open = useEffectEvent(() => {
    if (placeRef.current !== null) return
    placeRef.current = openingMinute(days, nowMs, timeZone)
    takePlace()
  })

  const reveal = useEffectEvent((startAt: string) => {
    placeRef.current = Math.max(0, slotOf(startAt, timeZone).minute - PROPOSED_LEAD_MINUTES)
    takePlace()
  })

  // Now is known at once; where another day opens depends on its events.
  const canOpen = ready || hasToday
  useEffect(() => {
    if (canOpen) open()
  }, [canOpen, openings])

  const proposedAt = proposed === null || proposed.allDay ? null : proposed.startAt
  useEffect(() => {
    if (proposedAt !== null) reveal(proposedAt)
  }, [proposedAt])

  const grid = (
    <ScrollView
      ref={scrollRef}
      testID="calendar-grid"
      className="flex-1"
      refreshControl={refreshControl}
      scrollEnabled={held === undefined}
      // So that the last hours can come above the sheet, too.
      contentContainerStyle={proposedAt === null ? undefined : { paddingBottom: windowHeight }}
      onLayout={onGridLayout}
      // The first one comes when the phone has laid the grid out, and only then can it scroll.
      onContentSizeChange={takePlace}
      scrollEventThrottle={SCROLL_EVENT_MS}
      onScroll={({ nativeEvent }) => {
        if (placeRef.current === null) return
        placeRef.current = (nativeEvent.contentOffset.y / sizes.hour) * MINUTES_PER_HOUR
      }}
    >
      <View style={{ height: contentHeight }}>
        <Hours sizes={sizes} gutter={gutter} use24h={use24h} />
        <View
          testID="calendar-columns"
          onLayout={onColumnsLayout}
          onTouchStart={onTouchStart}
          className="absolute right-0 flex-row"
          style={{ top: EDGE_ROOM, left: gutter, height: LAST_HOUR * sizes.hour }}
        >
          {days.map((day, index) => (
            <View
              key={day.date}
              className={`flex-1 ${days.length > 1 && index > 0 ? 'border-l border-border' : ''}`}
              style={{ paddingRight: index === days.length - 1 ? sizes.endGap : 0 }}
            >
              <DayColumn
                day={day.date}
                parts={day.timed}
                sizes={sizes}
                nowMinute={day.date === today ? now.hour * MINUTES_PER_HOUR + now.minute : null}
                timeZone={timeZone}
                use24h={use24h}
                onOpenEvent={onOpenEvent}
                onAddAt={onAddAt}
                drag={onDrop === undefined ? undefined : handle}
                liftedIds={liftedIds}
              />
            </View>
          ))}
          {proposed === null ? null : (
            <ProposedLayer
              proposed={proposed}
              days={days}
              sizes={sizes}
              timeZone={timeZone}
              use24h={use24h}
            />
          )}
          {moved.map((dragged) => (
            <DragLayer
              key={`${dragged.event.id} ${String(dragged.held)}`}
              dragged={dragged}
              days={days}
              sizes={sizes}
              timeZone={timeZone}
              use24h={use24h}
            />
          ))}
        </View>
      </View>
    </ScrollView>
  )
  if (onDrop === undefined) return grid

  return (
    // Android sees a hold only below one of these.
    <GestureHandlerRootView style={FILL}>
      {grid}
      {held === undefined ? null : (
        <DragTime dragged={held} withDay={days.length > 1} timeZone={timeZone} use24h={use24h} />
      )}
    </GestureHandlerRootView>
  )
}
