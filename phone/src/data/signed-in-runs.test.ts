import { reply } from '@/auth/testing'
import { clearRun, keepRun, runKeyOf } from '@/storage/kept-runs'

import { createSessionStore } from './session-store'
import type { SignedInData } from './signed-in'
import { createFakePhone, slowDown } from './testing'

const FIRST = runKeyOf('live', 'first', null)
const SECOND = runKeyOf('live', 'second', null)
const THIRD = runKeyOf('live', 'third', null)

/** Per call of the phone's storage. */
const SLOW_MS = 3
/** Longer than any sign-in or sign-out here takes. */
const ENOUGH_MS = 1_000
/** Past the last write of the slowest one. */
const OFFSETS = Array.from({ length: 60 }, (_, ms) => ms)

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms)

/** Somebody is signed in and has two sessions running. */
async function withTwoRuns() {
  const phone = createFakePhone()
  const app = phone.start()
  const store = createSessionStore(phone.store, () => app)
  const session = () => store.getState()
  await session().restore()
  await session().signIn()
  const data = app.openData()
  await keepRun(data.store, FIRST, 'a run')
  await keepRun(data.store, SECOND, 'a run')
  return { phone, app, session, data }
}

type Opened = Awaited<ReturnType<typeof withTwoRuns>>

const runsOn = ({ phone }: Opened) =>
  [...phone.store.entries.keys()].filter((key) => key.startsWith('cybond.run'))

/** The server ends the sign-in at the next request. */
async function endByServer({ phone, data }: Opened): Promise<void> {
  const accepts = jest.spyOn(phone.server, 'accepts').mockReturnValue(false)
  phone.server.next(reply(400, { error: 'invalid_grant' }))
  await data.source.getProfile()
  accepts.mockRestore()
}

/** What a session's screen does with its run, at any moment. */
const TAPS: readonly (readonly [string, (data: SignedInData) => Promise<void>])[] = [
  ['kept', ({ store }) => keepRun(store, THIRD, 'a run')],
  ['cleared', ({ store }) => clearRun(store, FIRST)],
]

describe.each(TAPS)('a run that is %s', (_what, tap) => {
  it('at any moment of a sign-out does not hold it up, and none stays', async () => {
    for (const offset of OFFSETS) {
      const opened = await withTwoRuns()
      slowDown(opened.phone.store, SLOW_MS)
      void opened.session().signOut()
      await pass(offset)
      void tap(opened.data)
      await pass(ENOUGH_MS)
      const { mode, signingOut, notice } = opened.session()
      expect({ offset, mode, signingOut, notice, left: runsOn(opened) }).toEqual({
        offset,
        mode: 'signed-out',
        signingOut: false,
        notice: null,
        left: [],
      })
    }
  })

  it('around the end by the server does not hold up the next sign-in, and none stays', async () => {
    for (const offset of OFFSETS) {
      const opened = await withTwoRuns()
      slowDown(opened.phone.store, SLOW_MS)
      // From before the end to after the next sign-in.
      setTimeout(() => void tap(opened.data), offset)
      await pass(SLOW_MS)
      await endByServer(opened)
      expect(opened.session().mode).toBe('signed-out')
      void opened.session().signIn()
      await pass(ENOUGH_MS)
      const { mode, signingIn } = opened.session()
      expect({ offset, mode, signingIn, left: runsOn(opened) }).toEqual({
        offset,
        mode: 'signed-in',
        signingIn: false,
        left: [],
      })
    }
  })
})

it('someone else signing in over a sign-in finds no run of it, whatever its screen still does', async () => {
  for (const [what, tap] of TAPS) {
    for (const offset of OFFSETS) {
      const opened = await withTwoRuns()
      slowDown(opened.phone.store, SLOW_MS)
      void opened.session().signIn()
      await pass(offset)
      void tap(opened.data)
      await pass(ENOUGH_MS)
      const { mode, signingIn } = opened.session()
      expect({ what, offset, mode, signingIn, left: runsOn(opened) }).toEqual({
        what,
        offset,
        mode: 'signed-in',
        signingIn: false,
        left: [],
      })
    }
  }
})

it('a screen of a sign-in that is over leaves the next one its runs, and their list', async () => {
  const opened = await withTwoRuns()
  const { app, session, data } = opened
  await session().signIn()
  await keepRun(app.openData().store, SECOND, 'of the next')
  await clearRun(data.store, FIRST)
  await clearRun(data.store, SECOND)
  expect(opened.phone.store.entries.get(SECOND)).toBe('of the next')

  await session().signOut()
  expect(runsOn(opened)).toEqual([])
})

describe('a run that cannot be removed', () => {
  async function stuck() {
    const opened = await withTwoRuns()
    const { store } = opened.phone
    const removeItem = store.removeItem
    store.removeItem = (key) =>
      key === FIRST ? Promise.reject(new Error('disk')) : removeItem(key)
    return { ...opened, mend: () => void (store.removeItem = removeItem) }
  }

  it('is told at the sign-out, and removed before the next sign-in', async () => {
    const { mend, ...opened } = await stuck()
    const { phone, session } = opened
    await phone.store.setItem('cybond.week.live', 'a week')
    await session().signOut()
    expect(session()).toMatchObject({
      mode: 'signed-out',
      notice: { kind: 'signed_out', revoked: true, wiped: false },
    })
    expect(phone.store.entries.has(FIRST)).toBe(true)
    // One that stays does not keep the rest.
    expect(phone.store.entries.has(SECOND)).toBe(false)
    expect(phone.store.entries.has('cybond.week.live')).toBe(false)

    await session().signIn()
    expect(session()).toMatchObject({ mode: 'signed-out', notice: { kind: 'storage' } })
    expect(phone.server.liveSignIns()).toBe(0)

    mend()
    await session().signIn()
    expect(session()).toMatchObject({ mode: 'signed-in', notice: null })
    expect(runsOn(opened)).toEqual([])
  })
})
