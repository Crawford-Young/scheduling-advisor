import type { ReactElement, ReactNode } from 'react'
import { Linking, Pressable, Switch, Text, View } from 'react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { useProfile } from '@/data/useProfile'
import { useReminders } from '@/features/reminders/useReminders'
import { MIN_TOUCH_TARGET } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

const LABEL = 'Reminders on this phone'
const LINE = 'font-sans text-sm text-muted-foreground'

function Line({ children }: { readonly children: string }): ReactElement {
  return <Text className={LINE}>{children}</Text>
}

/** The switch for the reminders the phone sets itself. Not there where it can't set any. */
export function RemindersRow(): ReactElement | null {
  const { available, on, allowed, turnOn, turnOff } = useReminders()
  const alsoOnTheWeb = useProfile().data?.remindersEnabled === true
  const { color, scheme } = useTheme()
  // White when off, in both themes: a dark one can't be seen on a dark page.
  const offThumb = scheme === 'dark' ? 'foreground' : 'background'
  if (!available) return null

  const about = (): ReactNode => {
    if (!on) return <Line>Get a reminder at the time set for each event.</Line>
    if (allowed === 'no') {
      return (
        <View className="gap-3">
          <Announced
            text="This phone does not let Cybond show notifications."
            className="font-sans text-sm text-foreground"
          />
          <Button
            label="Open settings"
            look="outline"
            onPress={() => void Linking.openSettings().catch(() => undefined)}
          />
        </View>
      )
    }
    return (
      <>
        <Line>
          Covers this week and the next. A change made elsewhere counts once you open this app.
        </Line>
        <Line>Set how long before an event you want it in Cybond on the web.</Line>
        {alsoOnTheWeb ? (
          <Line>Reminders are also on in Cybond on the web, so one can come twice.</Line>
        ) : null}
      </>
    )
  }

  return (
    <View className="my-4 gap-2 self-stretch border-y border-border py-3">
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel={LABEL}
        accessibilityState={{ checked: on }}
        onPress={() => void (on ? turnOff() : turnOn())}
        className="flex-row items-center gap-3 active:opacity-80"
        style={{ minHeight: MIN_TOUCH_TARGET }}
      >
        <Text className="flex-1 font-sans-medium text-base text-foreground">{LABEL}</Text>
        {/* Only drawn: the whole row is the switch. */}
        <View aria-hidden importantForAccessibility="no-hide-descendants" pointerEvents="none">
          <Switch
            value={on}
            trackColor={{ false: color('input'), true: color('accent') }}
            thumbColor={color(on ? 'accent-foreground' : offThumb)}
          />
        </View>
      </Pressable>
      {about()}
    </View>
  )
}
