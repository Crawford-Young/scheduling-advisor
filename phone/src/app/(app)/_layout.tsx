import { useState, type ReactElement } from 'react'
import { Stack } from 'expo-router'
import { UnderOverlays } from '@/components/Overlay'
import { DataProvider } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { getSignedIn, type SignedIn } from '@/data/signed-in'
import { SignedInContext } from '@/data/signed-in-context'
import { createDemoSource } from '@/demo/demo-source'
import { SignOutDialog } from '@/features/check-in-queue/SignOutDialog'
import { OpenedReminder } from '@/features/reminders/OpenedReminder'
import { ReminderSync } from '@/features/reminders/ReminderSync'
import { RefusedCheckIns } from '@/features/session/check-in/RefusedCheckIns'
import { SayWaiting } from '@/features/session/ScreenHeader'

function Screens(): ReactElement {
  return <Stack screenOptions={{ headerShown: false }} />
}

/** One sign-in's data, for as long as it lasts. The next one mounts its own. */
function LiveApp({ phone }: { readonly phone: SignedIn }): ReactElement {
  const [data] = useState(phone.openData)
  const { source, store, queue } = data

  return (
    <SignedInContext value={data}>
      <DataProvider mode="live" makeSource={() => source} store={store} queue={queue}>
        <UnderOverlays>
          <Screens />
        </UnderOverlays>
        <SayWaiting />
        <RefusedCheckIns />
        <SignOutDialog queue={queue} />
        <ReminderSync />
        <OpenedReminder />
      </DataProvider>
    </SignedInContext>
  )
}

export default function AppLayout(): ReactElement | null {
  const { mode, signIns } = useSession()

  if (mode === 'demo') {
    return (
      <DataProvider key="demo" mode="demo" makeSource={createDemoSource}>
        <UnderOverlays>
          <Screens />
        </UnderOverlays>
        <ReminderSync />
        <OpenedReminder />
      </DataProvider>
    )
  }
  const phone = mode === 'signed-in' ? getSignedIn() : null
  return phone === null ? null : <LiveApp key={`live-${signIns}`} phone={phone} />
}
