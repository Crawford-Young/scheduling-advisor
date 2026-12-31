import { useState, type ReactElement } from 'react'
import { KeyboardAvoidingView, RefreshControl, Text, View } from 'react-native'
import { useIsFocused } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Clock, Plus } from 'lucide-react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { CyFace } from '@/components/CyFace'
import { DemoBadge } from '@/components/DemoBadge'
import { StaleNotice } from '@/components/StaleNotice'
import { useData } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { useCy, type Cy } from '@/data/useCy'
import { IconButton } from '@/features/calendar/IconButton'
import { SheetHost } from '@/features/calendar/Sheet'
import { useTheme } from '@/theme/useTheme'
import { ChatList } from './ChatList'
import { Composer } from './Composer'
import { Conversation } from './Conversation'

const FACE_SIZE = 36
const LARGE_FACE_SIZE = 64
const STARTERS = ["What's on tomorrow?", 'Find time for a workout', 'Plan my week']
/** What the made-up Cy knows an answer to. */
const DEMO_STARTERS = ["What's on tomorrow?", 'Find time for a workout', 'Move my grocery run']

const NOT_THERE = {
  gone: 'This chat is gone. Start a new one.',
  offline: "You're offline and your chats aren't loaded yet.",
  failed: 'Your chats did not load.',
} as const

/** Of a chat that shows only what is on this phone. */
const NOT_LOADED = {
  offline: "You're offline and this chat isn't loaded yet.",
  failed: 'This chat did not load.',
} as const

function Empty({ cy, demo }: { readonly cy: Cy; readonly demo: boolean }): ReactElement {
  const { status, stale, refresh, startNew, setDraft } = cy
  if (status === 'loading') {
    return (
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel="Loading your chat"
        className="gap-3.5"
      >
        <View className="h-11 w-3/5 self-end rounded-lg bg-surface-raised" />
        <View className="ml-9 h-16 w-4/5 rounded-lg bg-surface-raised" />
      </View>
    )
  }
  if (status !== 'ready') {
    const why = status === 'gone' ? 'gone' : stale === 'offline' ? 'offline' : 'failed'
    return (
      <View className="grow items-center justify-center gap-4">
        <Announced
          text={NOT_THERE[why]}
          className="text-center font-sans text-base text-foreground"
        />
        {status === 'gone' ? (
          <Button label="Start a new chat" onPress={startNew} />
        ) : (
          <Button label="Try again" onPress={refresh} />
        )}
      </View>
    )
  }
  return (
    <View className="grow items-center justify-center gap-3">
      <CyFace size={LARGE_FACE_SIZE} />
      <Text className="pb-1 text-center font-sans text-base text-foreground">
        Ask me anything about your schedule.
      </Text>
      {(demo ? DEMO_STARTERS : STARTERS).map((words) => (
        <Button key={words} label={words} look="outline" onPress={() => setDraft(words)} />
      ))}
    </View>
  )
}

export function CyTab(): ReactElement {
  const cy = useCy()
  const demo = useSession((session) => session.mode === 'demo')
  const { today, timeZone } = useData()
  const [isListed, setListed] = useState(false)
  const isFocused = useIsFocused()
  const insets = useSafeAreaInsets()
  const { color } = useTheme()
  const { chatId, chats, stale, loadedAtMs, use24h, refresh, status } = cy
  const day = { today, timeZone, use24h }

  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <View className="flex-row items-center gap-2.5 border-b border-border py-2 pl-4 pr-1.5">
        <CyFace size={FACE_SIZE} />
        <View className="shrink grow flex-row flex-wrap items-center gap-x-2.5">
          <Text
            accessibilityRole="header"
            className="font-sans-bold text-xl leading-7 text-foreground"
          >
            Cy
          </Text>
          {demo ? <DemoBadge /> : null}
        </View>
        <IconButton
          label="Your chats"
          Icon={Clock}
          onPress={() => {
            chats.reload()
            setListed(true)
          }}
        />
        <IconButton label="New chat" Icon={Plus} onPress={cy.startNew} />
      </View>
      <KeyboardAvoidingView behavior="padding" className="flex-1">
        {stale === null || status !== 'ready' ? null : (
          <View className="items-start gap-2 px-4 pt-3">
            {loadedAtMs === 0 ? (
              <>
                <Announced text={NOT_LOADED[stale]} className="font-sans text-sm text-foreground" />
                <Button label="Load again" look="outline" onPress={refresh} />
              </>
            ) : (
              <StaleNotice {...{ stale, loadedAtMs, ...day, refresh }} />
            )}
          </View>
        )}
        <Conversation
          key={chatId}
          {...cy}
          refreshControl={
            <RefreshControl
              refreshing={cy.refreshing}
              onRefresh={refresh}
              tintColor={color('muted-foreground')}
              colors={[color('accent-text')]}
              progressBackgroundColor={color('surface')}
            />
          }
        >
          <Empty cy={cy} demo={demo} />
        </Conversation>
        <Composer {...cy} />
      </KeyboardAvoidingView>
      <SheetHost>
        {isListed && isFocused ? (
          <ChatList
            {...{ chats, chatId, ...day }}
            onOpen={(id) => {
              cy.open(id)
              setListed(false)
            }}
            onClose={() => setListed(false)}
          />
        ) : null}
      </SheetHost>
    </View>
  )
}
