import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  AppState,
  Platform,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type ScrollViewInstance,
  type ViewProps,
} from 'react-native'
import * as Haptics from 'expo-haptics'
import { usePanGesture, type PanGesture } from 'react-native-gesture-handler'
import { columnAt, dropTime, edgeSpeed, scrolled } from '@/pure/calendar-drag'
import { MINUTES_PER_HOUR, type DayPart, type DayParts } from '@/pure/calendar-parts'
import type { EventTime } from '@/pure/event-times'
import type { ScheduleEvent } from '@/pure/types'

/** How long a finger rests on an event before it lifts. */
const HOLD_MS = 400
/** Further than this before then, and it is a scroll or a swipe. Under gesture-handler's own 15,
 * where a move of just that far lifts the event at once in a browser. */
const STILL = [-10, 10] as [number, number]

/** With a promise back, the event stays where it was dropped until that settles. */
export type DropEvent = (event: ScheduleEvent, time: EventTime) => void | Promise<unknown>

/** The event that is out of its place, and the time it stands at. */
export interface Dragged {
  readonly event: ScheduleEvent
  readonly time: Pick<ScheduleEvent, 'startAt' | 'endAt'>
  /** Still under the finger; false once it was dropped and is being saved. */
  readonly held: boolean
}

interface Point {
  readonly x: number
  readonly y: number
}

/** Where the finger took a block: `at` in the day columns' own points, x from the block's day. */
interface Grab {
  readonly part: DayPart
  /** The share of the day's width before the block. */
  readonly left: number
  readonly at: Point
  readonly screen: Point
}

/** What a block calls while a finger is on it. It stays the same for the life of the grid. */
export interface DragHandle {
  readonly grab: (grab: Grab) => void
  readonly move: (screen: Point) => void
  readonly drop: () => void
  readonly cancel: () => void
  readonly isHeld: () => boolean
}

export interface DragGrid {
  readonly days: readonly DayParts[]
  /** The height of an hour. */
  readonly hour: number
  readonly timeZone: string
  /** Above midnight, inside the scroll. */
  readonly topRoom: number
  readonly contentHeight: number
  /** The minute at the top of the grid. */
  readonly placeRef: RefObject<number | null>
  readonly scrollRef: RefObject<ScrollViewInstance | null>
  readonly onDrop: DropEvent | undefined
}

export interface EventDrag {
  readonly handle: DragHandle
  /** Those dropped before and still being saved, then the one under the finger. */
  readonly moved: readonly Dragged[]
  readonly onGridLayout: (event: LayoutChangeEvent) => void
  readonly onColumnsLayout: (event: LayoutChangeEvent) => void
  readonly onTouchStart: (event: GestureResponderEvent) => void
}

interface Hold {
  readonly event: ScheduleEvent
  readonly dates: string
  readonly grabbed: { readonly day: string; readonly minute: number }
  /** The finger in the day columns when the hold began, and on the screen then and now. */
  readonly start: Point
  readonly startScreen: Point
  screen: Point
  readonly startOffset: number
  /** The scroll offset. Kept here, because the grid reports its own late. */
  offset: number
  time: EventTime | null
}

function datesOf(days: readonly DayParts[]): string {
  return days.map((day) => day.date).join()
}

/** The event as the grid has it now, if it still stands where it was taken from. */
function current({ event, dates }: Hold, days: readonly DayParts[]): ScheduleEvent | undefined {
  if (datesOf(days) !== dates) return undefined
  return days
    .flatMap((day) => day.timed)
    .map((part) => part.event)
    .find(
      ({ id, startAt, endAt }) =>
        id === event.id && startAt === event.startAt && endAt === event.endAt,
    )
}

/** Holds the one drag of an hour grid: where the event is, the scroll at the edges, its end. */
export function useEventDrag(grid: DragGrid): EventDrag {
  const [held, setHeld] = useState<Dragged | null>(null)
  const [dropped, setDropped] = useState<readonly Dragged[]>([])
  const gridRef = useRef(grid)
  const holdRef = useRef<Hold | null>(null)
  const frameRef = useRef(0)
  const widthRef = useRef(0)
  const heightRef = useRef(0)

  const handle = useMemo((): DragHandle => {
    function letGo(): void {
      holdRef.current = null
      cancelAnimationFrame(frameRef.current)
    }

    function fingerY(hold: Hold): number {
      return hold.start.y + hold.screen.y - hold.startScreen.y + hold.offset - hold.startOffset
    }

    function follow(hold: Hold): void {
      const { days, hour, timeZone } = gridRef.current
      const x = hold.start.x + hold.screen.x - hold.startScreen.x
      const day = columnAt(
        x,
        widthRef.current,
        days.map(({ date }) => date),
      )
      const pointed = { day, minute: (fingerY(hold) / hour) * MINUTES_PER_HOUR }
      const time = dropTime(hold.event, { grabbed: hold.grabbed, pointed }, timeZone)
      if (time?.startAt === hold.time?.startAt) return
      hold.time = time
      setHeld({ event: hold.event, time: time ?? hold.event, held: true })
    }

    function scrollOn(hold: Hold, since: number): void {
      frameRef.current = requestAnimationFrame((now) => {
        const { hour, topRoom, contentHeight, placeRef, scrollRef } = gridRef.current
        const height = heightRef.current
        const speed = edgeSpeed(topRoom + fingerY(hold) - hold.offset, height)
        const next = scrolled(hold.offset, speed, now - since, contentHeight - height)
        if (speed !== 0 && next !== hold.offset) {
          hold.offset = next
          placeRef.current = (next / hour) * MINUTES_PER_HOUR
          scrollRef.current?.scrollTo({ y: next, animated: false })
          follow(hold)
        }
        scrollOn(hold, now)
      })
    }

    function cancel(): void {
      if (holdRef.current === null) return
      letGo()
      setHeld(null)
    }

    return {
      cancel,
      isHeld: () => holdRef.current !== null,
      grab: ({ part, left, at, screen }) => {
        // Two events held at once are two fingers.
        if (holdRef.current !== null) return cancel()
        const { days, hour, placeRef } = gridRef.current
        const column = widthRef.current / days.length
        const index = days.findIndex((day) => day.date === part.date)
        const offset = ((placeRef.current ?? 0) / MINUTES_PER_HOUR) * hour
        const hold: Hold = {
          event: part.event,
          dates: datesOf(days),
          grabbed: { day: part.date, minute: (at.y / hour) * MINUTES_PER_HOUR },
          start: { x: (index + left) * column + at.x, y: at.y },
          startScreen: screen,
          screen,
          startOffset: offset,
          offset,
          time: null,
        }
        holdRef.current = hold
        setHeld({ event: part.event, time: part.event, held: true })
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined)
        scrollOn(hold, performance.now())
      },
      move: (screen) => {
        if (holdRef.current === null) return
        holdRef.current.screen = screen
        follow(holdRef.current)
      },
      drop: () => {
        const hold = holdRef.current
        if (hold === null) return
        const event = current(hold, gridRef.current.days)
        const saving =
          hold.time === null || event === undefined
            ? undefined
            : gridRef.current.onDrop?.(event, hold.time)
        letGo()
        setHeld(null)
        if (hold.time === null || saving === undefined) return
        const latest = { event: hold.event, time: hold.time, held: false }
        // An event dropped twice stands where it was dropped last.
        setDropped((now) => [...now.filter(({ event: { id } }) => id !== hold.event.id), latest])
        const clear = (): void => setDropped((now) => now.filter((one) => one !== latest))
        saving.then(clear, clear)
      },
    }
  }, [])

  useEffect(() => {
    gridRef.current = grid
    const hold = holdRef.current
    if (hold !== null && current(hold, grid.days) === undefined) handle.cancel()
  })

  useEffect(() => {
    const app = AppState.addEventListener('change', (state) => {
      if (state !== 'active') handle.cancel()
    })
    return () => {
      app.remove()
      handle.cancel()
    }
  }, [handle])

  return {
    handle,
    moved: held === null ? dropped : [...dropped, held],
    onGridLayout: ({ nativeEvent }) => {
      heightRef.current = nativeEvent.layout.height
    },
    onColumnsLayout: ({ nativeEvent }) => {
      widthRef.current = nativeEvent.layout.width
    },
    onTouchStart: ({ nativeEvent }) => {
      if (nativeEvent.touches.length > 1) handle.cancel()
    },
  }
}

export interface BlockPlace {
  readonly part: DayPart
  /** The share of the day's width before the block, and the points above it. */
  readonly left: number
  readonly top: number
}

export interface BlockDrag {
  readonly gesture: PanGesture
  /** For the view inside the control. */
  readonly holdProps: ViewProps
  /** Runs a press, unless it is only the end of a drag. */
  readonly press: (run: () => void) => void
}

/** The hold of one block. A finger that moves before it lifts is scrolling or swiping. */
export function useBlockDrag(drag: DragHandle, { part, left, top }: BlockPlace): BlockDrag {
  const wasHeldRef = useRef(false)
  const gesture = usePanGesture({
    testID: `drag ${part.event.id} ${part.date}`,
    activateAfterLongPress: HOLD_MS,
    failOffsetX: STILL,
    failOffsetY: STILL,
    maxPointers: 1,
    disableReanimated: true,
    onActivate: ({ x, y, absoluteX, absoluteY }) => {
      wasHeldRef.current = true
      const screen = { x: absoluteX, y: absoluteY }
      drag.grab({ part, left, at: { x, y: top + y }, screen })
    },
    onUpdate: ({ absoluteX, absoluteY, numberOfPointers }) => {
      if (numberOfPointers > 1) drag.cancel()
      else drag.move({ x: absoluteX, y: absoluteY })
    },
    onDeactivate: ({ canceled }) => {
      if (canceled) drag.cancel()
      else drag.drop()
    },
    onFinalize: () => {
      // The browser sends the click of a mouse that lets go right after this.
      setTimeout(() => {
        wasHeldRef.current = false
      })
    },
  })

  return {
    gesture,
    holdProps: {
      testID: 'event-hold',
      // On a phone a hold takes the touch away from the control and the swipe between days. A
      // browser does not, so there this view has the touch, and keeps it for as long as it holds.
      onStartShouldSetResponder: () => Platform.OS === 'web',
      onResponderTerminationRequest: () => !drag.isHeld(),
    },
    press: (run) => {
      if (!wasHeldRef.current) run()
    },
  }
}
