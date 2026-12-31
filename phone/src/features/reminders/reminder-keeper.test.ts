import { createBreakableStore } from '@/auth/testing'
import { at, makeEvent } from '@/features/calendar/testing'
import type { ScheduleEvent } from '@/pure/types'

import type { Loaded } from './plan'
import { createReminderHome, type ReminderKeeper } from './reminder-keeper'
import { createFakeNotifications } from './testing'

const SETTING = 'cybond.reminders.live'
const { setTimeout: wait } = jest.requireActual<{
  readonly setTimeout: (done: () => void, ms: number) => unknown
}>('timers')
const settled = (): Promise<void> => new Promise((resolve) => wait(resolve, 5))

const event = (id: string, over: Partial<ScheduleEvent> = {}): ScheduleEvent =>
  makeEvent(id, at('17:30'), null, { remindMinutesBefore: 10, ...over })

function loaded(...events: readonly ScheduleEvent[]): Loaded {
  const weeks = [{ timeZone: 'Etc/UTC', to: '2027-01-09', truncated: false, events }]
  return { weeks, events, timeZone: 'Etc/UTC', use24h: false }
}

function setUp() {
  const phone = createFakeNotifications()
  const store = createBreakableStore()
  const home = createReminderHome({ mode: 'live', phone, store })
  let isOver = false
  const keeper = home.open(() => !isOver)!
  const end = (): void => {
    isOver = true
  }
  const names = () => [...phone.scheduled.keys()].sort()
  return { phone, store, home, keeper, end, names }
}

async function turnedOn() {
  const all = setUp()
  await all.keeper.start()
  await all.keeper.turnOn()
  return all
}

async function show(keeper: ReminderKeeper, ...events: readonly ScheduleEvent[]): Promise<void> {
  keeper.follow(loaded(...events))
  await settled()
}

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(at('08:00')), doNotFake: ['nextTick', 'queueMicrotask'] })
})
afterEach(() => {
  jest.useRealTimers()
})

describe('the choice', () => {
  it('is off for a person who never chose, and nothing is asked or set', async () => {
    const { phone, keeper, names } = setUp()
    expect(keeper.getState()).toEqual({ on: false, allowed: null })
    await keeper.start()
    await show(keeper, event('a'))
    expect(keeper.getState()).toEqual({ on: false, allowed: 'ask' })
    expect(names()).toEqual([])
    expect(phone.calls).not.toContain('ask')
  })

  it('turns on, asks the phone, and is kept for the next start', async () => {
    const { phone, store, keeper, names } = await turnedOn()
    expect(keeper.getState()).toEqual({ on: true, allowed: 'yes' })
    await show(keeper, event('a'))
    expect(names()).toEqual(['live.a'])

    const next = createReminderHome({ mode: 'live', phone, store }).open(() => true)!
    await next.start()
    expect(next.getState()).toEqual({ on: true, allowed: 'yes' })
  })

  it('is on, with the answer unknown, while the phone asks', async () => {
    const { phone, keeper } = setUp()
    await keeper.start()
    const seen: unknown[] = []
    const stop = keeper.subscribe(() => seen.push(keeper.getState()))
    const turning = keeper.turnOn()
    // The question itself sends the app to the back and to the front again.
    await keeper.look()
    await turning
    stop()
    expect(seen).toEqual([
      { on: true, allowed: null },
      { on: true, allowed: 'yes' },
    ])
    expect(phone.calls.filter((name) => name === 'ask')).toHaveLength(1)
  })

  it.each(['no', 'ask'] as const)(
    'sends the person to the settings when the phone still says "%s"',
    async (answer) => {
      const { phone, keeper, names } = setUp()
      phone.answer = answer
      await keeper.turnOn()
      expect(keeper.getState()).toEqual({ on: true, allowed: 'no' })
      await show(keeper, event('a'))
      expect(names()).toEqual([])

      phone.permission = 'yes'
      await keeper.look()
      await settled()
      expect(keeper.getState()).toEqual({ on: true, allowed: 'yes' })
      expect(names()).toEqual(['live.a'])
    },
  )

  it('keeps the answer to the question over what was read around it', async () => {
    const { phone, keeper } = setUp()
    let read: (allowed: 'ask') => void = () => undefined
    let answer: (allowed: 'yes') => void = () => undefined
    const allowed = jest.spyOn(phone, 'allowed')
    allowed.mockReturnValueOnce(new Promise((resolve) => (read = resolve)))
    jest.spyOn(phone, 'ask').mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const before = keeper.look()
    const turning = keeper.turnOn()
    // The dialog closing brings the app to the front.
    await keeper.look()
    expect(allowed).toHaveBeenCalledTimes(1)
    answer('yes')
    await turning
    read('ask')
    await before
    expect(keeper.getState()).toEqual({ on: true, allowed: 'yes' })
  })

  it('turns off: all of ours go, and so does the setting', async () => {
    const { phone, store, keeper, names } = await turnedOn()
    await show(keeper, event('a'))
    phone.tray.add('live.old')
    phone.scheduled.set('demo.z', phone.scheduled.get('live.a')!)
    await keeper.turnOff()
    await show(keeper, event('b'))
    expect(keeper.getState().on).toBe(false)
    expect(names()).toEqual(['demo.z'])
    expect(phone.tray.size).toBe(0)
    expect(store.entries.size).toBe(0)
  })

  it('stops a sync under way when it is turned off', async () => {
    const { phone, keeper, names } = await turnedOn()
    let turningOff: Promise<void> | undefined
    phone.onWrite = () => {
      turningOff ??= keeper.turnOff()
    }
    await show(keeper, event('a'), event('b'))
    await turningOff
    expect(phone.calls).not.toContain('set live.b')
    expect(names()).toEqual([])
  })

  it('sets them again when it is turned off and on at once', async () => {
    const { store, keeper, names } = await turnedOn()
    await show(keeper, event('a'))
    await Promise.all([keeper.turnOff(), keeper.turnOn()])
    await settled()
    expect(names()).toEqual(['live.a'])
    expect(store.entries.has(SETTING)).toBe(true)
  })

  it('is the last one, also when the phone was still read', async () => {
    const { keeper } = setUp()
    const starting = keeper.start()
    await Promise.all([starting, keeper.turnOn()])
    expect(keeper.getState().on).toBe(true)
  })

  it('never rejects, whatever the phone does', async () => {
    const { phone, store, keeper } = setUp()
    phone.broken.add('allowed').add('ask').add('removeAll live')
    store.locked = true
    await keeper.start()
    await keeper.turnOn()
    expect(keeper.getState()).toEqual({ on: true, allowed: null })
    await keeper.turnOff()
    expect(keeper.getState().on).toBe(false)
  })

  it('removes at the start what a failed switch left', async () => {
    const { phone, keeper, names } = await turnedOn()
    await show(keeper, event('a'))
    phone.broken.add('removeAll live')
    await keeper.turnOff()
    expect(names()).toEqual(['live.a'])
    phone.broken.clear()
    await keeper.start()
    await settled()
    expect(names()).toEqual([])
  })

  it('removes nothing when the setting cannot be read', async () => {
    const { phone, store, keeper } = setUp()
    store.locked = true
    await keeper.start()
    await settled()
    expect(phone.calls).not.toContain('removeAll live')
  })
})

describe('a sync', () => {
  it('writes only what is different', async () => {
    const { phone, keeper } = await turnedOn()
    await show(keeper, event('a'), event('b'), event('c'))
    phone.calls.length = 0
    await show(keeper, event('a'), event('b', { title: 'Other' }))
    expect(phone.calls).toEqual(['list', 'remove live.c', 'set live.b'])
  })

  it('sets all of them again once after a start, because a force stop loses them', async () => {
    const { phone, home, keeper } = await turnedOn()
    await show(keeper, event('a'))
    const next = home.open(() => true)!
    await next.start()
    phone.calls.length = 0
    await show(next, event('a'))
    await show(next, event('a'))
    expect(phone.calls).toEqual(['list', 'set live.a', 'list'])
  })

  it('sets them again until all of them could be', async () => {
    const { phone, home, keeper } = await turnedOn()
    await show(keeper, event('a'))
    const next = home.open(() => true)!
    await next.start()
    phone.broken.add('set live.a')
    await show(next, event('a'))
    phone.broken.clear()
    phone.calls.length = 0
    await show(next, event('a'))
    await show(next, event('a'))
    expect(phone.calls).toEqual(['list', 'set live.a', 'list'])
  })

  it('takes only the newest of those that wait', async () => {
    const { phone, keeper, names } = await turnedOn()
    keeper.follow(loaded(event('a')))
    await Promise.resolve()
    await Promise.resolve()
    keeper.follow(loaded(event('b')))
    keeper.follow(loaded(event('c')))
    await settled()
    expect(phone.calls).not.toContain('set live.b')
    expect(names()).toEqual(['live.c'])
  })

  it('goes on after one that fails, and repairs it the next time', async () => {
    const { phone, keeper, names } = await turnedOn()
    phone.broken.add('set live.a')
    await show(keeper, event('a'), event('b'))
    expect(names()).toEqual(['live.b'])

    phone.broken.clear()
    phone.broken.add('remove live.a')
    await keeper.look()
    await settled()
    expect(names()).toEqual(['live.a', 'live.b'])
    await show(keeper, event('c'))
    expect(names()).toEqual(['live.a', 'live.c'])
    phone.broken.clear()
    await show(keeper, event('c'))
    expect(names()).toEqual(['live.c'])
  })

  it('tries again when the phone could not say what is set', async () => {
    const { phone, keeper, names } = await turnedOn()
    phone.broken.add('list')
    await show(keeper, event('a'))
    expect(names()).toEqual([])
    phone.broken.clear()
    await keeper.look()
    await settled()
    expect(names()).toEqual(['live.a'])
  })
})

describe('when it is over', () => {
  it('removes all of it, for the next person too', async () => {
    const { phone, store, home, keeper, end, names } = await turnedOn()
    await show(keeper, event('a'))
    phone.tray.add('live.old')
    end()
    await home.clear()
    expect(names()).toEqual([])
    expect(phone.tray.size).toBe(0)
    expect(store.entries.size).toBe(0)

    const next = home.open(() => true)!
    await next.start()
    expect(next.getState().on).toBe(false)
  })

  it.each(['set live.a', 'remove live.old', 'list'])(
    'puts nothing back from a sync that was at "%s"',
    async (moment) => {
      const { phone, store, home, keeper, end, names } = await turnedOn()
      phone.scheduled.set('live.old', {
        eventId: 'old',
        startAt: at('12:00'),
        fireAtMs: Date.parse(at('11:50')),
        title: 'Old',
        body: 'Starts at 12:00 PM',
      })
      let cleared: Promise<void> | undefined
      const leave = (): void => {
        if (cleared !== undefined || phone.calls.at(-1) !== moment) return
        end()
        cleared = home.clear()
      }
      phone.onWrite = leave
      const list = phone.list
      Object.assign(phone, {
        list: async (mode: 'live') => {
          const set = await list(mode)
          leave()
          return set
        },
      })
      await show(keeper, event('a'), event('b'))
      await cleared
      expect(cleared).toBeDefined()
      expect(phone.calls).not.toContain('set live.b')
      expect(names()).toEqual([])
      expect(store.entries.size).toBe(0)
      expect(phone.calls.at(-1)).toBe('removeAll live')
    },
  )

  it('keeps and sets nothing more', async () => {
    const { phone, store, home, keeper, end, names } = await turnedOn()
    end()
    await home.clear()
    phone.calls.length = 0
    await keeper.turnOn()
    await show(keeper, event('a'))
    await keeper.turnOff()
    await keeper.start()
    await settled()
    expect(names()).toEqual([])
    expect(store.entries.size).toBe(0)
    expect(phone.calls.filter((name) => /^(set|remove)/.test(name))).toEqual([])
  })

  it('says when something stays behind, after trying all', async () => {
    const { phone, store, home, end } = await turnedOn()
    end()
    phone.broken.add('removeAll live')
    await expect(home.clear()).rejects.toThrow('made-up')
    expect(store.entries.size).toBe(0)

    phone.broken.clear()
    store.locked = true
    phone.tray.add('live.old')
    await expect(home.clear()).rejects.toThrow()
    expect(phone.tray.size).toBe(0)
  })
})

it('keeps nothing on a device without notifications', async () => {
  const home = createReminderHome({ mode: 'demo', phone: null, store: createBreakableStore() })
  expect(home.open(() => true)).toBeNull()
  await home.clear()
})
