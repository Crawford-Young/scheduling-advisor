import type { ReactElement } from 'react'
import { Platform, Text, useWindowDimensions, type ColorValue } from 'react-native'
import { Tabs } from 'expo-router/js-tabs'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Calendar, MessageSquare, Sun, Target, User, type LucideIcon } from 'lucide-react-native'
import { fonts } from '@/theme/tokens'
import { useTheme } from '@/theme/useTheme'

/** Room for the icon and the padding around it and the label, above the home bar. */
const BAR_WITHOUT_LABEL = 42

/** The label's line is set so the tails of "y" and "g" are not cut off. */
const LABEL = { fontSize: 11, lineHeight: 16 } as const

/** Five labels share the width, so they grow with the system's text size only this far. */
const MAX_LABEL_SCALE = 1.4

interface Tab {
  readonly name: string
  readonly title: string
  readonly Icon: LucideIcon
}

const TABS: readonly Tab[] = [
  { name: 'index', title: 'Today', Icon: Sun },
  { name: 'calendar', title: 'Calendar', Icon: Calendar },
  { name: 'habits', title: 'Habits', Icon: Target },
  { name: 'cy', title: 'Cy', Icon: MessageSquare },
  { name: 'me', title: 'Me', Icon: User },
]

function tabIcon(Icon: LucideIcon) {
  return function TabIcon({ color, size }: { color: ColorValue; size: number }): ReactElement {
    return <Icon color={color} size={size} />
  }
}

function TabLabel({ color, children }: { color: ColorValue; children: string }): ReactElement {
  return (
    <Text
      numberOfLines={1}
      maxFontSizeMultiplier={MAX_LABEL_SCALE}
      style={{ ...LABEL, color, fontFamily: fonts.sansMedium }}
    >
      {children}
    </Text>
  )
}

/** An iPhone's tab is a button to VoiceOver, so its name has to say that it is a tab, and which. */
function spokenName(title: string, index: number): string {
  return Platform.OS === 'ios' ? `${title}, tab, ${index + 1} of ${TABS.length}` : title
}

export default function TabsLayout(): ReactElement {
  const { color } = useTheme()
  const insets = useSafeAreaInsets()
  const { fontScale } = useWindowDimensions()
  const labelHeight = LABEL.lineHeight * Math.min(fontScale, MAX_LABEL_SCALE)

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarLabelPosition: 'below-icon',
        tabBarActiveTintColor: color('foreground'),
        tabBarInactiveTintColor: color('muted-foreground'),
        tabBarLabel: TabLabel,
        tabBarStyle: {
          height: BAR_WITHOUT_LABEL + labelHeight + insets.bottom,
          backgroundColor: color('background'),
          borderTopColor: color('border'),
          borderTopWidth: 1,
        },
      }}
    >
      {TABS.map(({ name, title, Icon }, index) => (
        <Tabs.Screen
          key={name}
          name={name}
          options={{
            title,
            tabBarAccessibilityLabel: spokenName(title, index),
            tabBarIcon: tabIcon(Icon),
          }}
        />
      ))}
    </Tabs>
  )
}
