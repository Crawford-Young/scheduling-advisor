import { useState, type ReactElement } from 'react'
import { Stack } from 'expo-router'
import { DataProvider } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { getSignedIn, type SignedIn } from '@/data/signed-in'
import { createDemoSource } from '@/demo/demo-source'
import { RefusedCheckIns } from '@/features/session/check-in/RefusedCheckIns'

function Screens(): ReactElement {
  return <Stack screenOptions={{ headerShown: false }} />
}

/** One sign-in's data, for as long as it lasts. The next one mounts its own. */
function LiveApp({ phone }: { readonly phone: SignedIn }): ReactElement {
  const [{ source, store, queue }] = useState(phone.openData)

  return (
    <DataProvider mode="live" makeSource={() => source} store={store} queue={queue}>
      <Screens />
      <RefusedCheckIns />
    </DataProvider>
  )
}

export default function AppLayout(): ReactElement | null {
  const { mode, signIns } = useSession()

  if (mode === 'demo') {
    return (
      <DataProvider key="demo" mode="demo" makeSource={createDemoSource}>
        <Screens />
      </DataProvider>
    )
  }
  const phone = mode === 'signed-in' ? getSignedIn() : null
  return phone === null ? null : <LiveApp key={`live-${signIns}`} phone={phone} />
}
