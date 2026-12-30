import { checkInsKey } from '@/features/check-in-queue/check-in-queue'
import { readStoredList } from '@/features/check-in-queue/stored-list'
import { createDisk, createGate, settled } from '@/features/check-in-queue/testing'

import { createCheckInsOnPhone } from './check-ins-on-phone'

const signIn = { send: jest.fn(), isCurrent: () => true }

async function withOneCheckIn() {
  const disk = createDisk()
  const checkIns = createCheckInsOnPhone(disk.store)
  const signedIn = checkIns.open(signIn)
  await signedIn.queue.enqueue('run', { kind: 'day', answer: 'did' })
  return { disk, checkIns, signedIn }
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
  const { disk, checkIns, signedIn } = await withOneCheckIn()
  disk.full = true
  await expect(checkIns.leave(() => true)).rejects.toThrow('disk full')
  disk.full = false
  await expect(signedIn.knownAs('a')).rejects.toThrow('This sign-in is over')
  expect(held(disk)).toEqual([checkInsKey('signed-in')])
})

describe('while a sign-in is left and its tokens still count', () => {
  /** What comes while it is put aside, before the first write of that. */
  async function whileLeaving(
    { disk, checkIns }: Awaited<ReturnType<typeof withOneCheckIn>>,
    late: () => Promise<void>,
  ) {
    const write = createGate()
    disk.writeAfter = write.opened
    const left = checkIns.leave(() => true)
    await settled()
    const refused = expect(late()).rejects.toThrow('This sign-in is over')
    write.open()
    await Promise.all([left, refused])
  }

  it('a late answer about its account does not name the next one', async () => {
    const parts = await withOneCheckIn()
    const { knownAs } = parts.signedIn
    await whileLeaving(parts, () => knownAs('a'))
    expect(held(parts.disk)).toEqual([checkInsKey('unknown')])
  })

  it('a no to the earlier ones does not delete what is being put aside', async () => {
    const parts = await withOneCheckIn()
    const { disk, checkIns } = parts
    await checkIns.leave(() => true)
    const { queue, earlier } = checkIns.open(signIn)
    await queue.enqueue('swim', { kind: 'day', answer: 'did' })
    await whileLeaving(parts, () => earlier.remove())
    const { waiting } = readStoredList(disk.entries.get(checkInsKey('unknown'))!)
    expect(waiting.map(({ eventId }) => eventId)).toEqual(['run', 'swim'])
  })
})
