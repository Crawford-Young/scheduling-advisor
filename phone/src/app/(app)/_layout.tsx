import type { ReactElement } from 'react'
import { Stack } from 'expo-router'
import { DataProvider } from '@/data/DataProvider'
import { createDemoSource } from '@/demo/demo-source'

export default function AppLayout(): ReactElement {
  return (
    <DataProvider mode="demo" makeSource={createDemoSource}>
      <Stack screenOptions={{ headerShown: false }} />
    </DataProvider>
  )
}
