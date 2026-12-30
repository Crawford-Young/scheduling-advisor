import type { SaveCheckInRequest } from '@/api/contract'
import { reply } from '@/auth/testing'
import type { TappedCheckIn } from '@/features/check-in-queue/check-in-queue'
import type { StoredList } from '@/features/check-in-queue/stored-list'

import { createSessionStore } from './session-store'
import type { SignOutAnswer } from './sign-out'
import type { SignedInData } from './signed-in'
import { createFakePhone } from './testing'

const DID: TappedCheckIn = { kind: 'day', answer: 'did' }
const AT = '2027-01-05T18:00:00.000Z'
const DAY: SaveCheckInRequest = { ...DID, checkedInAt: AT }
const SESSION: SaveCheckInRequest = {
  kind: 'session',
  routeId: 'home',
  results: [{ itemId: 'plank', status: 'done' }],
  checkedInAt: AT,
}
const LONGEST_WAIT_MS = 10_000

const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0))
const offline = (): never => {
  throw new Error('no network')
}

async function signedIn() {
  const phone = createFakePhone()
  const app = phone.start()
  const store = createSessionStore(phone.store, () => app)
  const session = () => store.getState()
  await session().restore()
  await session().signIn()
  const saved: string[] = []
  const online = (path: string, token: string): undefined => void saved.push(`${path} ${token}`)
  phone.onSave = online

  async function answer(given: SignOutAnswer): Promise<void> {
    session().signOutQuestion!.answer(given)
    await nextTick()
  }
  /** Until that is done or a question is there. */
  async function askToLeave(): Promise<void> {
    void session().signOut()
    await nextTick()
  }
  return { phone, app, session, saved, online, answer, askToLeave, data: app.openData() }
}

type Opened = Awaited<ReturnType<typeof signedIn>>

/** Offline with a check-in that waits, and the question about it. */
async function asked(): Promise<Opened> {
  const opened = await signedIn()
  await opened.data.queue.enqueue('run', DID)
  opened.phone.onSave = offline
  await opened.askToLeave()
  expect(opened.session()).toMatchObject({
    mode: 'signed-in',
    signingOut: true,
    signOutQuestion: { status: 'asked' },
  })
  return opened
}

const eventsIn = ({ queue }: SignedInData) => queue.list().waiting.map(({ eventId }) => eventId)
const checkInsOn = ({ phone }: Opened) =>
  [...phone.store.entries.keys()].filter((key) => key.startsWith('cybond.check-ins'))

const isSignedOut = ({ session, phone }: Opened): void => {
  expect(session()).toMatchObject({
    mode: 'signed-out',
    signingOut: false,
    signOutQuestion: null,
    notice: null,
  })
  expect(phone.server.liveSignIns()).toBe(0)
}

describe('a sign-out', () => {
  it('sends what waits, and then asks nothing', async () => {
    const opened = await signedIn()
    await opened.data.queue.enqueue('run', DID)
    await opened.session().signOut()
    expect(opened.saved).toEqual(['/events/run/check-in access-1'])
    isSignedOut(opened)
    expect(checkInsOn(opened)).toEqual([])
  })

  it('asks nothing about a yes or no that was refused, and leaves none for the next', async () => {
    const opened = await signedIn()
    const refused = [{ eventId: 'run', checkIn: DAY }]
    await opened.data.queue.take({ waiting: [], refused, unreadable: [] })
    await opened.session().signOut()
    isSignedOut(opened)
    expect(checkInsOn(opened)).toEqual([])
  })

  const LEFT: readonly (readonly [string, StoredList])[] = [
    [
      'a refused session',
      { waiting: [], refused: [{ eventId: 'run', checkIn: SESSION }], unreadable: [] },
    ],
    ['a piece nobody can read', { waiting: [], refused: [], unreadable: ['made up'] }],
  ]
  it.each(LEFT)('asks about %s', async (_what, left) => {
    const opened = await signedIn()
    await opened.data.queue.take(left)
    await opened.askToLeave()
    expect(opened.session().signOutQuestion).toMatchObject({ status: 'asked' })
    await opened.answer('leave')
    isSignedOut(opened)
    expect(checkInsOn(opened)).toEqual([])
  })

  it('asks when the phone could not read what waits', async () => {
    const opened = await signedIn()
    const next = opened.phone.start()
    const store = createSessionStore(opened.phone.store, () => next)
    await store.getState().restore()
    opened.phone.store.locked = true
    void store.getState().signOut()
    await nextTick()
    expect(store.getState()).toMatchObject({
      mode: 'signed-in',
      signOutQuestion: { status: 'asked' },
    })
    opened.phone.store.locked = false
    store.getState().signOutQuestion!.answer('again')
    await nextTick()
    expect(store.getState()).toMatchObject({ mode: 'signed-out', signOutQuestion: null })
  })

  describe('with the question open', () => {
    it('stays signed in, with the check-in still waiting', async () => {
      const opened = await asked()
      await opened.answer('stay')
      expect(opened.session()).toMatchObject({
        mode: 'signed-in',
        signingOut: false,
        signOutQuestion: null,
      })
      expect(eventsIn(opened.data)).toEqual(['run'])

      opened.phone.onSave = opened.online
      await opened.data.queue.flush({ retryNow: true })
      expect(opened.saved).toEqual(['/events/run/check-in access-1'])
    })

    it('signs out and deletes them', async () => {
      const opened = await asked()
      await opened.answer('leave')
      isSignedOut(opened)
      expect(opened.saved).toEqual([])
      expect(checkInsOn(opened)).toEqual([])
    })

    it('tries again, and signs out once they are sent', async () => {
      const opened = await asked()
      opened.phone.onSave = opened.online
      await opened.answer('again')
      expect(opened.saved).toEqual(['/events/run/check-in access-1'])
      isSignedOut(opened)
    })

    it('says that it tries, and asks again when that did not help', async () => {
      const opened = await asked()
      opened.session().signOutQuestion!.answer('again')
      await Promise.resolve()
      expect(opened.session().signOutQuestion).toMatchObject({ status: 'trying' })
      await nextTick()
      expect(opened.session().signOutQuestion).toMatchObject({ status: 'not_sent' })
      await opened.answer('stay')
      expect(eventsIn(opened.data)).toEqual(['run'])
    })

    it('goes on by itself when something else sent them meanwhile', async () => {
      const opened = await asked()
      opened.phone.onSave = opened.online
      await opened.data.queue.flush({ retryNow: true })
      await nextTick()
      isSignedOut(opened)
    })

    it('says when they could not be deleted, and still lets the person out', async () => {
      const opened = await asked()
      opened.phone.store.locked = true
      await opened.answer('leave')
      expect(opened.session()).toMatchObject({
        mode: 'signed-in',
        signOutQuestion: { status: 'not_deleted' },
      })
      expect(eventsIn(opened.data)).toEqual(['run'])

      await opened.answer('leave')
      expect(opened.session()).toMatchObject({
        mode: 'signed-out',
        signOutQuestion: null,
        notice: { kind: 'signed_out', wiped: false },
      })
      expect(checkInsOn(opened)).toHaveLength(1)
    })

    it('asks no more when they were sent while they could not be deleted', async () => {
      const opened = await asked()
      const { queue } = opened.data
      jest.spyOn(queue, 'clear').mockImplementationOnce(async () => {
        opened.phone.onSave = opened.online
        await queue.flush({ retryNow: true })
        throw new Error('disk')
      })
      await opened.answer('leave')
      expect(opened.saved).toEqual(['/events/run/check-in access-1'])
      isSignedOut(opened)
    })

    it('gives way to a newer sign-in, which is asked before anything is sent', async () => {
      const opened = await asked()
      const { app, phone, session, saved, online } = opened
      phone.onSave = online
      await session().signIn()
      await nextTick()
      expect(session()).toMatchObject({
        mode: 'signed-in',
        signIns: 2,
        signingOut: false,
        signOutQuestion: null,
      })
      expect(phone.server.liveSignIns()).toBe(1)

      const next = app.openData()
      await next.queue.flush({ retryNow: true })
      await nextTick()
      expect(saved).toEqual([])
      expect(next.earlier.asks()).toBe(true)
    })

    it('does not come back when a newer sign-in lands before they are deleted', async () => {
      const { data, session, answer } = await asked()
      jest.spyOn(data.queue, 'clear').mockImplementationOnce(async () => {
        await session().signIn()
        throw new Error('stopped')
      })
      await answer('leave')
      await nextTick()
      expect(session()).toMatchObject({ mode: 'signed-in', signIns: 2, signOutQuestion: null })
    })

    it('closes when the server ends the sign-in, and the check-in stays', async () => {
      const opened = await asked()
      jest.spyOn(opened.phone.server, 'accepts').mockReturnValue(false)
      opened.phone.server.next(reply(400, { error: 'invalid_grant' }))
      await opened.data.source.getProfile()
      await nextTick()
      expect(opened.session()).toMatchObject({
        mode: 'signed-out',
        signingOut: false,
        signOutQuestion: null,
        notice: { kind: 'ended' },
      })
      expect(checkInsOn(opened)).toHaveLength(1)
    })
  })

  describe('while the network hangs', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms)

    async function hanging() {
      const opening = signedIn()
      await pass(1)
      const opened = await opening
      await opened.data.queue.enqueue('run', DID)
      const release = opened.phone.holdApi()
      void opened.session().signOut()
      await pass(LONGEST_WAIT_MS - 1)
      expect(opened.session()).toMatchObject({ signingOut: true, signOutQuestion: null })
      await pass(1)
      return { ...opened, release }
    }

    it('asks in the end, and signs out when the answer comes after all', async () => {
      const opened = await hanging()
      expect(opened.session().signOutQuestion).toMatchObject({ status: 'asked' })
      opened.release()
      await pass(1)
      isSignedOut(opened)
    })

    it('can be stayed in at once, also during another try', async () => {
      const { session } = await hanging()
      session().signOutQuestion!.answer('again')
      await pass(1)
      expect(session().signOutQuestion).toMatchObject({ status: 'trying' })
      session().signOutQuestion!.answer('stay')
      await pass(1)
      expect(session()).toMatchObject({ mode: 'signed-in', signingOut: false })
    })

    it('opens no question for a sign-in that is over by then', async () => {
      const opening = signedIn()
      await pass(1)
      const opened = await opening
      await opened.data.queue.enqueue('run', DID)
      const release = opened.phone.holdApi()
      void opened.session().signOut()
      await pass(1)
      await opened.session().signIn()
      await pass(LONGEST_WAIT_MS)
      release()
      await pass(1)
      expect(opened.session()).toMatchObject({
        mode: 'signed-in',
        signIns: 2,
        signingOut: false,
        signOutQuestion: null,
      })
    })
  })
})
