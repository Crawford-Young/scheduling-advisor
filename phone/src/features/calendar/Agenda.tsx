import { useMemo, useRef, type ReactElement } from 'react'
import {
  Pressable,
  SectionList,
  Text,
  useWindowDimensions,
  View,
  type RefreshControlProps,
} from 'react-native'
import { Pin } from 'lucide-react-native'
import {
  agendaOpening,
  agendaSections,
  type AgendaRow,
  type AgendaSection,
} from '@/pure/calendar-agenda'
import type { DayParts } from '@/pure/calendar-parts'
import { formatDayLabel } from '@/pure/days'
import type { Habits, ScheduleEvent } from '@/pure/types'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'
import { fillOf } from './event-look'

const PIN_SIZE = 18
const TIME_WIDTH = 72
/** From this text size on, the time and the title no longer fit beside each other. */
const STACK_FROM_SCALE = 1.3
/** A screenful and a bit; the list draws the rest as it scrolls. */
const FIRST_ROWS = 14

interface RowProps {
  readonly row: AgendaRow
  readonly onOpenEvent: (event: ScheduleEvent) => void
}

function Row({ row, onOpenEvent }: RowProps): ReactElement {
  const { color, scheme } = useTheme()
  const { fontScale } = useWindowDimensions()
  const { event } = row.part
  const stacked = fontScale > STACK_FROM_SCALE

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={row.label}
      onPress={() => onOpenEvent(event)}
      className="flex-row items-stretch gap-3 px-4 py-2 active:bg-surface-raised"
      style={{ minHeight: MIN_TOUCH_TARGET }}
    >
      <View
        testID="agenda-row-text"
        className="flex-1 gap-x-3 gap-y-1"
        style={{ flexDirection: stacked ? 'column' : 'row' }}
      >
        <Text
          className="self-center font-sans text-sm text-muted-foreground"
          style={stacked ? { alignSelf: 'flex-start' } : { width: TIME_WIDTH }}
        >
          {row.time}
        </Text>
        <View className="flex-row gap-3" style={stacked ? undefined : { flex: 1 }}>
          <View
            testID="event-bar"
            className="w-1 rounded-full"
            style={{ backgroundColor: fillOf(event, scheme) }}
          />
          <View className="flex-1 justify-center">
            <Text className="font-sans-medium text-base leading-[22px] text-foreground">
              {event.title}
            </Text>
            {row.detail === '' ? null : (
              <Text className="font-sans text-sm leading-[18px] text-muted-foreground">
                {row.detail}
              </Text>
            )}
          </View>
        </View>
      </View>
      {event.fixed ? (
        <View testID="event-pin" className="justify-center">
          <Pin size={PIN_SIZE} color={color('muted-foreground')} />
        </View>
      ) : null}
    </Pressable>
  )
}

interface SectionTitleProps {
  readonly section: AgendaSection
  /** A line sets a day apart from the one above. */
  readonly divided: boolean
}

function SectionTitle({ section, divided }: SectionTitleProps): ReactElement {
  const { date, title, subtitle } = section
  const day = formatDayLabel(date)

  return (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel={day.startsWith(title) ? day : `${title}, ${day}`}
      className="flex-row flex-wrap items-baseline gap-x-2 border-border bg-background px-4 pb-1 pt-3"
      style={divided ? { borderTopWidth: 1 } : undefined}
    >
      <Text className="font-sans-bold text-[17px] leading-6 text-foreground">{title}</Text>
      <Text className="font-sans text-sm text-muted-foreground">{subtitle}</Text>
    </View>
  )
}

export interface AgendaProps {
  readonly days: readonly DayParts[]
  readonly today: string
  readonly nowMs: number
  readonly timeZone: string
  readonly use24h: boolean
  readonly habits: Habits | null
  readonly refreshControl: ReactElement<RefreshControlProps>
  readonly onOpenEvent: (event: ScheduleEvent) => void
}

/** The days as a list, without the empty ones. New dates mount a new one. */
export function Agenda(props: AgendaProps): ReactElement {
  const { days, today, nowMs, timeZone, use24h, habits, refreshControl, onOpenEvent } = props
  const listRef = useRef<SectionList<AgendaRow, AgendaSection>>(null)
  const openedRef = useRef(false)
  const sections = useMemo(
    () => agendaSections(days, { today, timeZone, use24h, habits }),
    [days, today, timeZone, use24h, habits],
  )

  function open(): void {
    if (openedRef.current) return
    openedRef.current = true
    const { section, row } = agendaOpening(sections, today, nowMs, days[0]!.date)
    if (section === 0 && row === 0) return
    listRef.current?.scrollToLocation({
      sectionIndex: section,
      // The title of a section counts as its row 0.
      itemIndex: row === 0 ? 0 : row + 1,
      viewPosition: 0,
      animated: false,
    })
  }

  return (
    <SectionList
      ref={listRef}
      testID="calendar-agenda"
      className="flex-1 border-t border-border"
      contentContainerClassName="pb-6"
      sections={sections}
      keyExtractor={(row) => row.key}
      initialNumToRender={FIRST_ROWS}
      stickySectionHeadersEnabled
      refreshControl={refreshControl}
      renderSectionHeader={({ section }) => (
        <SectionTitle section={section} divided={section.date !== sections[0]!.date} />
      )}
      renderItem={({ item }) => <Row row={item} onOpenEvent={onOpenEvent} />}
      onContentSizeChange={open}
      // Too far down to be drawn yet: the list stays at the top.
      onScrollToIndexFailed={() => undefined}
    />
  )
}
