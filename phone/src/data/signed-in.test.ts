import AsyncStorage from '@react-native-async-storage/async-storage'
import { Platform } from 'react-native'

import { getPhoneAuth } from '@/auth/phone-auth'
import { API_BASE_URL } from '@/config'
import { createWeekCache, type LoadedWeek } from '@/storage/week-cache'

import { getSignedIn, type SignedIn } from './signed-in'
import { createFakePhone, PROFILE } from './testing'

jest.mock('@/auth/phone-auth', () => ({ getPhoneAuth: jest.fn() }))

const WEEK: LoadedWeek = {
  week: { timeZone: 'Etc/UTC', from: '2027-01-02', to: '2027-01-09', truncated: false, events: [] },
  profile: PROFILE,
  habits: null,
}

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
  await createWeekCache(data.store, 'live').save(WEEK)
  expect(await createWeekCache(data.store, 'live').read()).toMatchObject(WEEK)

  await signOut(app)
  expect(phone.store.entries.size).toBe(0)

  // A screen that has not gone yet.
  await createWeekCache(data.store, 'live').save(WEEK)
  expect(phone.store.entries.size).toBe(0)

  await signIn(app)
  const next = app.openData()
  await createWeekCache(next.store, 'live').save(WEEK)
  expect(await createWeekCache(data.store, 'live').read()).toBeNull()
  expect(await createWeekCache(next.store, 'live').read()).toMatchObject(WEEK)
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
  const saved = createWeekCache(data.store, 'live').save(WEEK)
  const cleared = app.clearData()
  finish()
  await Promise.all([saved, cleared])
  expect(phone.store.entries.size).toBe(0)
})

it('says so when the week cannot be emptied', async () => {
  const { phone, app } = await signedInPhone()
  phone.store.locked = true
  await expect(app.clearData()).rejects.toThrow()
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
    const request = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.reject(new TypeError('Network request failed')))
    jest.spyOn(auth.tokens, 'getAccessToken').mockResolvedValue('made-up')
    await AsyncStorage.setItem('cybond.week.live', 'old')

    const app = getSignedIn()!
    expect(getSignedIn()).toBe(app)
    expect(getPhoneAuth).toHaveBeenCalledTimes(1)
    await app.clearData()
    expect(await AsyncStorage.getAllKeys()).toEqual([])
    await app.openData().source.getProfile()
    expect(request).toHaveBeenCalledWith(`${API_BASE_URL}/profile`, expect.anything())
  })
})
