import { useState, useSyncExternalStore, type ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { useData } from '@/data/DataProvider'
import type { SignedInData } from '@/data/signed-in'
import { useSignedInData } from '@/data/signed-in-context'

function Question({ earlier }: Pick<SignedInData, 'earlier'>): ReactElement | null {
  const asks = useSyncExternalStore(earlier.subscribe, earlier.asks)
  const { checkIns } = useData()
  const [state, setState] = useState<'asked' | 'busy' | 'failed'>('asked')
  if (!asks) return null

  async function answer(job: () => Promise<void>): Promise<void> {
    setState('busy')
    try {
      await job()
    } catch {
      setState('failed')
    }
  }

  async function send(): Promise<void> {
    await earlier.send()
    // Now, and not when the pause after a failed try is over.
    checkIns?.flush()
  }

  return (
    <View className="mx-4 mt-3 gap-3 rounded-lg border border-border bg-surface p-4">
      <Text className="font-sans text-[15px] text-foreground">
        There are check-ins on this phone from before you signed in. Send them to this account?
      </Text>
      {state === 'failed' ? (
        <Announced
          text="That did not work. They are still on this phone. Try again."
          className="font-sans text-[15px] text-foreground"
        />
      ) : null}
      <View className="flex-row flex-wrap gap-2.5">
        <Button label="Send" busy={state === 'busy'} onPress={() => void answer(send)} />
        <Button
          label="Delete"
          look="outline"
          busy={state === 'busy'}
          onPress={() => void answer(earlier.remove)}
        />
      </View>
    </View>
  )
}

/** Whether to send what an earlier sign-in left on this phone. Nothing when there is none. */
export function EarlierCheckIns(): ReactElement | null {
  const data = useSignedInData()
  return data === null ? null : <Question earlier={data.earlier} />
}
