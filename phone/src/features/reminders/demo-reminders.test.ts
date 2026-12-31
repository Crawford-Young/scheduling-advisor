import { createBreakableStore } from '@/auth/testing'

import { createDemoReminders } from './demo-reminders'
import { createFakeNotifications } from './testing'

function setUp() {
  const phone = createFakeNotifications()
  return { phone, demo: createDemoReminders(createBreakableStore(), phone) }
}

it('is the same for as long as the demo lasts', () => {
  const { demo } = setUp()
  expect(demo.current()).toBe(demo.current())
})

it('starts anew, and off, once the demo was left', async () => {
  const { phone, demo } = setUp()
  const before = demo.current()!
  await before.turnOn()
  phone.tray.add('demo.a')

  const cleared = demo.clear()
  // Entered again before all was removed.
  const next = demo.current()!
  expect(next).not.toBe(before)
  await cleared
  await next.start()
  expect(next.getState().on).toBe(false)
  expect(phone.tray.size).toBe(0)

  await before.turnOn()
  const later = demo.current()!
  await later.start()
  expect(later.getState().on).toBe(false)
})

it('keeps the choice of the next one, made while the last one is removed', async () => {
  const { demo } = setUp()
  await demo.current()!.turnOn()
  const cleared = demo.clear()
  const next = demo.current()!
  await Promise.all([cleared, next.turnOn()])
  const again = demo.current()!
  await again.start()
  expect(again.getState().on).toBe(true)
})

it('is null where there are no notifications', async () => {
  const demo = createDemoReminders(createBreakableStore(), null)
  expect(demo.current()).toBeNull()
  await demo.clear()
})
