import AsyncStorage from '@react-native-async-storage/async-storage'
import { fetch } from 'expo/fetch'
import { Platform } from 'react-native'

import { getPhoneAuth } from '@/auth/phone-auth'
import { reply } from '@/auth/testing'
import { API_BASE_URL } from '@/config'
import type { TappedCheckIn } from '@/features/check-in-queue/check-in-queue'
import { createGate } from '@/features/check-in-queue/testing'
import { keepRun, runKeyOf } from '@/storage/kept-runs'
import { createWeekCache, type KeptWeek } from '@/storage/week-cache'
import { createKeptMove } from '@/storage/kept-move'
import { createKeptOutbox, type KeptMessages } from '@/storage/kept-outbox'
import { at, makeEvent } from '@/features/calendar/testing'

import { getSignedIn, type SignedIn, type SignedInData } from './signed-in'
import { createFakePhone, PROFILE, type FakePhone } from './testing'

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }))
jest.mock('@/auth/phone-auth', () => ({ getPhoneAuth: jest.fn() }))

const WEEK: KeptWeek = {
  timeZone: 'Etc/UTC',
  from: '2027-01-02',
  to: '2027-01-09',
  truncated: false,
  events: [],
}
const KEPT = { week: { data: WEEK, loadedAtMs: 0 }, profile: null, habits: null }

const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0))

const signIn = ({ auth, clearData }: SignedIn): Promise<unknown> =>
  auth.session.signIn({ clearCaches: clearData })
const signOut = ({ auth, clearData }: SignedIn): Promise<unknown> =>
  auth.session.signOut({ confirm: [], clearCaches: clearData })

async function signedInPhone() {
  const phone = createFakePhone()
  const app = phone.start()
  await signIn(app)
  return { phone, app, data: app.openData() }
}

it('asks the API with the tokens of the sign-in, renewed when they are refused', async () => {
  const { phone, app, data } = await signedInPhone()
  expect(await data.source.getProfile()).toEqual({ ok: true, data: PROFILE })

  jest.spyOn(phone.server, 'accepts').mockReturnValueOnce(false)
  expect(await data.source.getProfile()).toEqual({ ok: true, data: PROFILE })

  expect(phone.server.refreshes()).toBe(1)
  expect(await app.auth.session.restore()).toBe('signed_in')
})

it('reads tokens that cannot be renewed just now as offline', async () => {
  const { phone, data } = await signedInPhone()
  jest.spyOn(phone.server, 'accepts').mockReturnValue(false)
  phone.server.next('offline')
  expect(await data.source.getProfile()).toEqual({ ok: false, error: { kind: 'offline' } })
})

it('answers nothing of a sign-in that is over', async () => {
  const { phone, app, data } = await signedInPhone()
  const release = phone.holdApi()
  const asked = data.source.getProfile()
  await signOut(app)
  await signIn(app)
  release()

  expect(await asked).toEqual({ ok: false, error: { kind: 'unauthorized' } })
  expect(await app.openData().source.getProfile()).toEqual({ ok: true, data: PROFILE })
})

it('keeps the week for the sign-in it was loaded for', async () => {
  const { phone, app, data } = await signedInPhone()
  await createWeekCache(data.store, 'live').save('week', WEEK, 0)
  expect(await createWeekCache(data.store, 'live').read()).toEqual(KEPT)

  await signOut(app)
  expect(phone.store.entries.size).toBe(0)

  // A screen that has not gone yet.
  await createWeekCache(data.store, 'live').save('week', WEEK, 0)
  expect(phone.store.entries.size).toBe(0)

  await signIn(app)
  const next = app.openData()
  await createWeekCache(next.store, 'live').save('week', WEEK, 0)
  expect(await createWeekCache(data.store, 'live').read()).toMatchObject({ week: null })
  expect(await createWeekCache(next.store, 'live').read()).toEqual(KEPT)
  await next.store.removeItem('cybond.week.live')
  expect(phone.store.entries.size).toBe(0)
})

it('empties the week after a save that had begun', async () => {
  const { phone, app, data } = await signedInPhone()
  const write = phone.store.setItem
  let finish!: () => void
  const slow = new Promise<void>((resolve) => {
    finish = resolve
  })
  phone.store.setItem = async (key, value) => {
    await slow
    await write(key, value)
  }
  const saved = createWeekCache(data.store, 'live').save('week', WEEK, 0)
  const cleared = app.clearData()
  finish()
  await Promise.all([saved, cleared])
  expect(phone.store.entries.size).toBe(0)
})

it('leaves no kept move to the next person, nor one saved after signing out', async () => {
  const { phone, app, data } = await signedInPhone()
  const move = {
    event: makeEvent('Swim', at('13:00'), at('14:00')),
    time: { startAt: at('17:00'), endAt: at('18:00'), allDay: false },
  }
  await createKeptMove(data.store, 'live').save(move)
  expect(phone.store.entries.has('cybond.move.live')).toBe(true)
  await signOut(app)
  await createKeptMove(data.store, 'live').save(move)
  await signIn(app)

  expect(await createKeptMove(app.openData().store, 'live').read()).toBeNull()
})

describe('messages to Cy that were not sent', () => {
  const messages: KeptMessages = {
    account: 'own',
    outbox: [
      {
        chatId: 'chat-a',
        id: 'm1',
        text: 'Made up',
        state: 'not_sent',
        why: { kind: 'offline' },
        above: null,
      },
    ],
  }

  it('wait for the same account when a sign-in ends by itself', async () => {
    const { app, data } = await signedInPhone()
    const outbox = createKeptOutbox(data.store)
    await outbox.save(messages)
    await app.clearData()
    expect(await outbox.read()).toEqual({ account: null, outbox: [] })
    expect(await outbox.readAside('own')).toEqual(messages.outbox)
  })

  it('are gone after a sign-out, those of an earlier sign-in too', async () => {
    const { phone, app, data } = await signedInPhone()
    const outbox = createKeptOutbox(data.store)
    await outbox.save(messages)
    await app.clearData()
    await outbox.save(messages)
    await app.clearAll()
    expect(phone.store.entries.size).toBe(0)
  })
})

it('says so when the week cannot be emptied', async () => {
  const { phone, app } = await signedInPhone()
  phone.store.locked = true
  await expect(app.clearData()).rejects.toThrow()
})

it('says that a run stays only once the week is emptied too', async () => {
  const { phone, app, data } = await signedInPhone()
  const run = runKeyOf('live', 'run', null)
  await keepRun(data.store, run, 'a run')
  await createWeekCache(data.store, 'live').save('week', WEEK, 0)
  const remove = phone.store.removeItem
  const gate = createGate()
  phone.store.removeItem = async (key) => {
    if (key === run) throw new Error('disk')
    await gate.opened
    await remove(key)
  }
  const told = jest.fn()
  const cleared = app.clearData().catch(told)
  await nextTick()
  expect(told).not.toHaveBeenCalled()

  gate.open()
  await cleared
  expect(told).toHaveBeenCalledWith(new Error('disk'))
  expect(phone.store.entries.has('cybond.week.live')).toBe(false)
})

describe('the check-ins', () => {
  const DID: TappedCheckIn = { kind: 'day', answer: 'did' }
  const UNKNOWN = 'cybond.check-ins.unknown'

  /** What the API received to keep: the event, and the token it came with. */
  function savedOn(phone: FakePhone) {
    const saved: { path: string; token: string }[] = []
    phone.onSave = (path, token) => {
      saved.push({ path, token })
      return undefined
    }
    return saved
  }

  /** Someone whose sign-in is over by itself, with a check-in that was not sent. */
  async function leftBehind(id?: string) {
    const phone = createFakePhone()
    if (id !== undefined) phone.answers.set('/profile', () => reply(200, { ...PROFILE, id }))
    const app = phone.start()
    await signIn(app)
    const data = app.openData()
    await data.source.getProfile()
    await data.queue.enqueue('run', DID)
    const accepts = jest.spyOn(phone.server, 'accepts').mockReturnValue(false)
    phone.server.next(reply(400, { error: 'invalid_grant' }))
    await data.source.getProfile()
    accepts.mockRestore()
    return { phone, app, data, saved: savedOn(phone) }
  }

  const loaded = async ({ queue }: SignedInData): Promise<void> => {
    await queue.flush()
    await nextTick()
  }

  it('wait in one queue for as long as the sign-in lasts, also over a restart', async () => {
    const { phone, app, data } = await signedInPhone()
    const saved = savedOn(phone)
    expect(app.openData()).toBe(data)
    await data.queue.enqueue('run', DID)

    const again = phone.start()
    await again.auth.session.restore()
    const next = again.openData()
    await loaded(next)
    expect(next.earlier.asks()).toBe(false)
    expect(saved).toEqual([{ path: '/events/run/check-in', token: 'access-1' }])
  })

  it('stay on the phone when the sign-in ends by itself, and take no more', async () => {
    const { phone, data, saved } = await leftBehind()
    await expect(data.queue.enqueue('swim', DID)).rejects.toThrow('stopped')
    expect(await data.queue.flush()).toMatchObject({ stopped: 'closed' })
    expect(saved).toEqual([])
    expect(JSON.stringify([...phone.store.entries])).toContain('run')
  })

  it('of an earlier sign-in are sent only after a yes, with the first moment', async () => {
    const { app, data, saved } = await leftBehind()
    const { checkIn } = data.queue.list().waiting[0]!
    await signIn(app)
    const next = app.openData()
    const heard = jest.fn()
    const stopListening = next.earlier.subscribe(heard)
    await loaded(next)
    expect(next.earlier.asks()).toBe(true)
    expect(heard).toHaveBeenCalledTimes(1)
    expect(next.queue.list().waiting).toEqual([])
    expect(saved).toEqual([])

    await Promise.all([next.earlier.send(), next.earlier.send()])
    expect(next.earlier.asks()).toBe(false)
    expect(next.queue.list().waiting).toEqual([{ eventId: 'run', checkIn }])
    await next.queue.flush()
    expect(saved).toEqual([{ path: '/events/run/check-in', token: 'access-2' }])
    stopListening()
    expect(heard).toHaveBeenCalledTimes(2)
  })

  it('of an earlier sign-in are deleted after a no, and nothing else', async () => {
    const { phone, app, saved } = await leftBehind()
    await signIn(app)
    const next = app.openData()
    await next.queue.enqueue('swim', DID)
    await next.earlier.remove()
    expect(next.earlier.asks()).toBe(false)
    expect(phone.store.entries.has(UNKNOWN)).toBe(false)
    await next.queue.flush()
    expect(saved.map(({ path }) => path)).toEqual(['/events/swim/check-in'])
  })

  it('are still asked about when the answer could not be kept', async () => {
    const { phone, app } = await leftBehind()
    await signIn(app)
    const { earlier, queue } = app.openData()
    await queue.flush()
    phone.store.locked = true
    await expect(earlier.send()).rejects.toThrow()
    await expect(earlier.remove()).rejects.toThrow()
    expect(earlier.asks()).toBe(true)
  })

  it('of two sign-ins that nobody was asked about wait together', async () => {
    const { phone, app } = await leftBehind()
    await signIn(app)
    await app.openData().queue.enqueue('swim', DID)
    await signIn(app)
    const { earlier, queue } = app.openData()
    await earlier.send()
    expect(queue.list().waiting.map(({ eventId }) => eventId)).toEqual(['run', 'swim'])
    expect([...phone.store.entries.keys()]).toEqual(['cybond.check-ins.signed-in'])
  })

  it('cannot be answered for once the sign-in that was asked is over', async () => {
    const { phone, app } = await leftBehind()
    await signIn(app)
    const { earlier } = app.openData()
    await signIn(app)
    await expect(earlier.send()).rejects.toThrow('over')
    await expect(earlier.remove()).rejects.toThrow('over')
    expect(phone.store.entries.has(UNKNOWN)).toBe(true)
  })

  it('go on without a question when the same person is known to be back', async () => {
    const { phone, app } = await leftBehind('sam')
    await signIn(app)
    const next = app.openData()
    await next.source.getProfile()
    await nextTick()
    expect(next.earlier.asks()).toBe(false)
    expect(next.queue.list().waiting).toMatchObject([{ eventId: 'run' }])
    await next.queue.clear()
    await signOut(app)
    expect(phone.store.entries.size).toBe(0)
  })

  it('never stand in the way of the rest when the phone cannot be read', async () => {
    const phone = createFakePhone()
    const profile = { ...PROFILE, id: 'sam' }
    phone.answers.set('/profile', () => reply(200, profile))
    const app = phone.start()
    await signIn(app)
    phone.store.locked = true
    const { source, earlier } = app.openData()
    expect(await source.getProfile()).toMatchObject({ ok: true, data: profile })
    await nextTick()
    expect(earlier.asks()).toBe(false)
  })

  it('wait for their own person when another one signs in', async () => {
    const { phone, app, saved } = await leftBehind('sam')
    phone.answers.set('/profile', () => reply(200, { ...PROFILE, id: 'alex' }))
    await signIn(app)
    const next = app.openData()
    await next.source.getProfile()
    await loaded(next)
    expect(next.earlier.asks()).toBe(false)
    expect(saved).toEqual([])
    expect(phone.store.entries.get('cybond.check-ins.id.sam')).toContain('run')
  })

  it('never go out with the next token, however late the renewal ends', async () => {
    const { phone, app, data } = await signedInPhone()
    const saved = savedOn(phone)
    await data.queue.enqueue('run', DID)
    jest.spyOn(phone.server, 'accepts').mockReturnValueOnce(false)
    const release = phone.server.holdAnswers()
    const round = data.queue.flush()
    await nextTick()
    expect(phone.server.refreshes()).toBe(1)
    const over = signOut(app)
    await nextTick()
    phone.server.holdAnswers()()
    await signIn(app)
    await app.openData().queue.flush()
    release()
    await Promise.all([round, over])
    await nextTick()
    expect(saved.map(({ token }) => token)).toEqual(['access-1'])
  })

  it.each(['getAccessToken', 'onUnauthorized'] as const)(
    'never go out with a token that %s answers after the sign-in',
    async (call) => {
      const { phone, app } = await signedInPhone()
      const saved = savedOn(phone)
      if (call === 'onUnauthorized') jest.spyOn(phone.server, 'accepts').mockReturnValueOnce(false)
      const next = createGate()
      const late = jest.spyOn(app.auth.tokens, call).mockImplementationOnce(async () => {
        await next.opened
        return 'of-the-next-person'
      })
      const { queue } = app.openData()
      await queue.enqueue('run', DID)
      const round = queue.flush()
      await nextTick()
      expect(late).toHaveBeenCalledTimes(1)
      await signOut(app)
      await signIn(app)
      next.open()
      await round
      expect(saved.map(({ token }) => token)).not.toContain('of-the-next-person')
    },
  )
})

describe('on this device', () => {
  const { auth } = createFakePhone().start()

  beforeEach(() => jest.mocked(getPhoneAuth).mockReset().mockReturnValue(auth))
  afterEach(() => jest.restoreAllMocks())

  it('has no sign-in in a browser', () => {
    jest.replaceProperty(Platform, 'OS', 'web')
    expect(getSignedIn()).toBeNull()
    expect(getPhoneAuth).not.toHaveBeenCalled()
  })

  it('is one for the whole app, with the network and storage of the phone', async () => {
    jest.mocked(fetch).mockRejectedValue(new TypeError('Network request failed'))
    jest.spyOn(auth.tokens, 'getAccessToken').mockResolvedValue('made-up')
    await AsyncStorage.setItem('cybond.week.live', 'old')

    const app = getSignedIn()!
    expect(getSignedIn()).toBe(app)
    expect(getPhoneAuth).toHaveBeenCalledTimes(1)
    await app.clearData()
    expect(await AsyncStorage.getAllKeys()).toEqual([])
    await app.openData().source.getProfile()
    expect(fetch).toHaveBeenCalledWith(`${API_BASE_URL}/profile`, expect.anything())
  })
})

describe('the reminders', () => {
  const REMINDER = {
    eventId: 'a',
    startAt: at('17:30'),
    fireAtMs: Date.parse(at('17:20')),
    title: 'Made up',
    body: 'Starting now',
  }

  it('go with the sign-in, and the next person starts without them', async () => {
    const { phone, app, data } = await signedInPhone()
    await data.reminders!.turnOn()
    phone.notifications.scheduled.set('live.a', REMINDER)
    phone.notifications.tray.add('live.b')
    await signOut(app)
    expect(phone.notifications.scheduled.size).toBe(0)
    expect(phone.notifications.tray.size).toBe(0)
    expect(phone.store.entries.size).toBe(0)

    // A screen that has not gone yet.
    await data.reminders!.turnOn()
    expect(phone.store.entries.size).toBe(0)

    await signIn(app)
    const next = app.openData().reminders!
    expect(next).not.toBe(data.reminders)
    await next.start()
    expect(next.getState().on).toBe(false)
  })

  it('that stay behind are told, and all else is still removed', async () => {
    const { phone, app } = await signedInPhone()
    await phone.store.setItem('cybond.week.live', 'made-up')
    phone.notifications.broken.add('removeAll live')
    await expect(app.clearData()).rejects.toThrow('made-up')
    expect(phone.store.entries.has('cybond.week.live')).toBe(false)
  })
})
