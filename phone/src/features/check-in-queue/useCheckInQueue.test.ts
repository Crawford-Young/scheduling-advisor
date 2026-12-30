import { act, renderHook } from '@testing-library/react-native'

import { createCheckInQueue } from './check-in-queue'
import { storedListText } from './stored-list'
import { createClock, createDisk, createFakeServer, createGate, settled } from './testing'
import { useCheckInQueue } from './useCheckInQueue'

const DID = { kind: 'day', answer: 'did' } as const

it('gives the count waiting, the refusals and a way to dismiss one', async () => {
  const clock = createClock()
  const disk = createDisk()
  const server = createFakeServer(clock.now)
  disk.entries.set('cybond.check-ins.person-1', 'broken')
  const queue = createCheckInQueue({
    store: disk.store,
    account: 'person-1',
    send: server.send,
    isCurrent: () => true,
    now: clock.now,
  })
  const { result } = await renderHook(() => useCheckInQueue(queue))
  await act(settled)
  expect(result.current).toMatchObject({
    loaded: true,
    waitingCount: 0,
    refused: [],
    unreadableCount: 1,
  })
  await act(async () => result.current.dismissUnreadable())
  expect(result.current.unreadableCount).toBe(0)

  await act(async () => {
    await queue.enqueue('run', DID)
    await queue.enqueue('swim', DID)
  })
  expect(result.current.waitingCount).toBe(2)

  // A second tap for an event on its way is still one event waiting.
  const gate = createGate()
  server.answerAfter = gate.opened
  server.fail = () => ({ kind: 'refused', status: 404, code: 'not_found' })
  const flushed = queue.flush()
  await act(async () => {
    await settled()
    await queue.enqueue('run', DID)
  })
  expect(queue.list().waiting).toHaveLength(3)
  expect(result.current.waitingCount).toBe(2)

  gate.open()
  await act(async () => void (await flushed))
  expect(result.current.waitingCount).toBe(0)
  expect(result.current.refused).toHaveLength(3)

  await act(async () => result.current.dismiss(result.current.refused[0]!))
  expect(result.current.refused).toHaveLength(2)
})

it('says when the list has not been read', async () => {
  const clock = createClock()
  const disk = createDisk()
  disk.locked = true
  const queue = createCheckInQueue({
    store: disk.store,
    account: 'person-1',
    send: createFakeServer(clock.now).send,
    isCurrent: () => true,
    now: clock.now,
  })
  const { result } = await renderHook(() => useCheckInQueue(queue))
  expect(result.current).toMatchObject({ loaded: false, waitingCount: 0 })
  disk.locked = false
  await act(async () => void (await queue.enqueue('run', DID)))
  expect(result.current).toMatchObject({ loaded: true, waitingCount: 1 })
})

it('counts the check-ins that are stuck', async () => {
  const clock = createClock()
  const disk = createDisk()
  const checkIn = { ...DID, checkedInAt: clock.now().toISOString() }
  const text = storedListText({
    waiting: [
      { eventId: 'run', checkIn, stuck: true },
      { eventId: 'swim', checkIn },
    ],
    refused: [],
    unreadable: [],
  })
  disk.entries.set('cybond.check-ins.person-1', text)
  const queue = createCheckInQueue({
    store: disk.store,
    account: 'person-1',
    send: createFakeServer(clock.now).send,
    isCurrent: () => true,
    now: clock.now,
  })
  const { result } = await renderHook(() => useCheckInQueue(queue))
  await act(settled)
  expect(result.current).toMatchObject({ waitingCount: 2, stuckCount: 1 })
})

it('has nothing to show without a queue: signed out, or the demo', async () => {
  const { result } = await renderHook(() => useCheckInQueue(null))
  expect(result.current).toMatchObject({
    loaded: true,
    waitingCount: 0,
    refused: [],
    unreadableCount: 0,
  })
  await expect(result.current.dismissUnreadable()).resolves.toBeUndefined()
  await expect(
    result.current.dismiss({ eventId: 'run', checkIn: { ...DID, checkedInAt: '' } }),
  ).resolves.toBeUndefined()
})
