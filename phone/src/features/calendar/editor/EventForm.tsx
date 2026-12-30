import type { ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Check } from 'lucide-react-native'
import { TextField } from '@/features/session/check-in/TextField'
import { MAX_DESCRIPTION, MAX_LOCATION, MAX_TITLE } from '@/pure/event-draft'
import { dayText, dayTimeText, slotsOf } from '@/pure/event-form'
import { presentTimeText } from '../ChangeFlow'
import { Chip } from './Chip'
import { ColorChoice } from './ColorChoice'
import { MoveChoice } from './MoveChoice'
import type { FormProps } from './QuickSheet'
import { SaveRow } from './SaveRow'

/** All of an event that can be changed here. */
export function EventForm({ form, clock, isBack, onPickTime }: FormProps): ReactElement {
  const { draft, event, isNews, change, setAllDay } = form
  const { start, end } = slotsOf(draft, clock.timeZone)
  const when = [
    { part: 'start', about: 'Starts', slot: start, instant: draft.startAt },
    { part: 'end', about: 'Ends', slot: end, instant: draft.endAt },
  ] as const

  return (
    <View className="gap-4">
      <Text accessibilityRole="header" className="font-sans-semibold text-lg text-foreground">
        {event === null ? 'New event' : 'Edit event'}
      </Text>
      {isNews && event !== null ? (
        <Text accessibilityLiveRegion="polite" className="font-sans text-[15px] text-warning-text">
          {`This event was changed somewhere else. ${presentTimeText(event, clock)}`}
        </Text>
      ) : null}
      <TextField
        label="Title"
        value={draft.title}
        maxLength={MAX_TITLE}
        onChange={(title) => change((now) => ({ ...now, title }))}
      />
      <View className="gap-2">
        <View className="flex-row">
          <Chip
            role="switch"
            text="All day"
            checked={draft.allDay}
            Icon={draft.allDay ? Check : undefined}
            onPress={() => setAllDay(!draft.allDay)}
          />
        </View>
        {when.map(({ part, about, slot, instant }) => (
          <View key={part} className="flex-row flex-wrap items-center justify-between gap-2">
            <Text aria-hidden className="font-sans-medium text-[15px] text-foreground">
              {about}
            </Text>
            <Chip
              about={about}
              text={
                draft.allDay && slot !== null
                  ? dayText(slot.day, clock.today)
                  : dayTimeText(instant, clock)
              }
              onPress={() => onPickTime(part)}
            />
          </View>
        ))}
      </View>
      <TextField
        label="Location"
        value={draft.location}
        maxLength={MAX_LOCATION}
        onChange={(location) => change((now) => ({ ...now, location }))}
      />
      <ColorChoice color={draft.color} onChange={(color) => change((now) => ({ ...now, color }))} />
      <MoveChoice fixed={draft.fixed} onChange={(fixed) => change((now) => ({ ...now, fixed }))} />
      {/* An event of a week comes without its notes: nobody writes over what they can't see. */}
      {event !== null && event.description === undefined ? null : (
        <TextField
          label="Notes"
          value={draft.description}
          maxLength={MAX_DESCRIPTION}
          multiline
          onChange={(description) => change((now) => ({ ...now, description }))}
        />
      )}
      <SaveRow form={form} careful={isBack} />
    </View>
  )
}
