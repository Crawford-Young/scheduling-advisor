import { checkInsKey } from '@/features/check-in-queue/check-in-queue'
import { createDisk } from '@/features/check-in-queue/testing'

import { createCheckInsOnPhone } from './check-ins-on-phone'

const signIn = { send: jest.fn(), isCurrent: () => true }

async function withOneCheckIn() {
  const disk = createDisk()
  const checkIns = createCheckInsOnPhone(disk.store)
  const { queue } = checkIns.open(signIn)
  await queue.enqueue('run', { kind: 'day', answer: 'did' })
  return { disk, checkIns }
}

const held = (disk: ReturnType<typeof createDisk>) => [...disk.entries.keys()]

it('puts aside what waits, and does not ask while nothing does', async () => {
  const { disk, checkIns } = await withOneCheckIn()
  await checkIns.leave(() => true)
  expect(held(disk)).toEqual([checkInsKey('unknown')])

  const { queue, earlier } = checkIns.open(signIn)
  await earlier.remove()
  await queue.enqueue('run', { kind: 'day', answer: 'did' })
  await queue.clear()
  await checkIns.leave(() => true)
  expect(held(disk)).toEqual([])
})

it('leaves alone what a newer sign-in holds by then', async () => {
  const { disk, checkIns } = await withOneCheckIn()
  await checkIns.leave(() => false)
  expect(held(disk)).toEqual([checkInsKey('signed-in')])
})

it('says so when it cannot, and loses nothing', async () => {
  const { disk, checkIns } = await withOneCheckIn()
  disk.full = true
  await expect(checkIns.leave(() => true)).rejects.toThrow('disk full')
  expect(held(disk)).toEqual([checkInsKey('signed-in')])
})
