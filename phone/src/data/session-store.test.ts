import { createMemoryStore, type KeyValueStore } from '@/storage/key-value'
import { createWeekCache } from '@/storage/week-cache'

import { createSessionStore } from './session-store'
import type { SignedIn } from './signed-in'
import { createFakePhone, type FakePhone } from './testing'

const ENDED = JSON.stringify({ error: 'invalid_grant' })

const failing: KeyValueStore = {
  getItem: () => Promise.reject(new Error('disk')),
  setItem: () => Promise.reject(new Error('disk')),
  removeItem: () => Promise.reject(new Error('disk')),
}

/** With nothing but the demo to offer. */
const inBrowser = (store: KeyValueStore) => createSessionStore(store, () => null)

it('starts signed out on a new phone', async () => {
  const session = inBrowser(createMemoryStore())
  expect(session.getState().mode).toBe('starting')
  await session.getState().restore()
  expect(session.getState().mode).toBe('signed-out')
})

it('comes back to the demo after a restart, until it is left', async () => {
  const store = createMemoryStore()
  await inBrowser(store).getState().startDemo()

  const second = inBrowser(store)
  await second.getState().restore()
  expect(second.getState().mode).toBe('demo')
  await second.getState().leaveDemo()
  expect(second.getState().mode).toBe('signed-out')

  const third = inBrowser(store)
  await third.getState().restore()
  expect(third.getState().mode).toBe('signed-out')
})

it('reads a stored mode it does not know as signed out', async () => {
  const store: KeyValueStore = { ...createMemoryStore(), getItem: async () => 'something else' }
  const session = inBrowser(store)
  await session.getState().restore()
  expect(session.getState().mode).toBe('signed-out')
})

it('clears the week kept for the demo when leaving, and no other', async () => {
  const store = createMemoryStore()
  const week = { timeZone: 'Etc/UTC', from: '2027-01-02', to: '2027-01-09', truncated: false }
  const loaded = { week: { ...week, events: [] }, profile: null, habits: null }
  await createWeekCache(store, 'demo').save(loaded)
  await createWeekCache(store, 'live').save(loaded)
  const session = inBrowser(store)
  await session.getState().startDemo()

  await session.getState().leaveDemo()

  expect(await createWeekCache(store, 'demo').read()).toBeNull()
  expect(await createWeekCache(store, 'live').read()).not.toBeNull()
})

it('does not undo a choice made while it was still reading', async () => {
  const session = inBrowser(createMemoryStore())
  const reading = session.getState().restore()
  await session.getState().startDemo()
  await reading
  expect(session.getState().mode).toBe('demo')
})

it('works for as long as the app runs when the phone cannot store anything', async () => {
  const session = inBrowser(failing)
  await session.getState().restore()
  expect(session.getState().mode).toBe('signed-out')
  await session.getState().startDemo()
  expect(session.getState().mode).toBe('demo')
  await session.getState().leaveDemo()
  expect(session.getState().mode).toBe('signed-out')
})

it('has nothing to sign in to or out of in a browser', async () => {
  const session = inBrowser(createMemoryStore())
  await session.getState().restore()
  await session.getState().signIn()
  await session.getState().signOut()
  expect(await session.getState().completeFromLink('made-up')).toBe('ignored')
  expect(session.getState()).toMatchObject({
    mode: 'signed-out',
    notice: null,
    signingIn: false,
    signingOut: false,
  })
})

describe('on a phone', () => {
  const WEEK = 'cybond.week.live'

  function open(phone: FakePhone, change: (app: SignedIn) => SignedIn = (app) => app) {
    const app = change(phone.start())
    const getSignedIn = jest.fn(() => app)
    const store = createSessionStore(phone.store, getSignedIn)
    return { app, getSignedIn, session: () => store.getState() }
  }

  async function signedIn() {
    const phone = createFakePhone()
    const opened = open(phone)
    await opened.session().restore()
    await opened.session().signIn()
    return { phone, ...opened }
  }

  /** The browser was closed, and the redirect is still to come. */
  async function linkToCome(
    phone: FakePhone,
    { session }: Pick<ReturnType<typeof open>, 'session'>,
  ) {
    phone.browser.open = async () => ({ type: 'dismiss' })
    await session().signIn()
    return phone.allow(phone.pages.at(-1)!)
  }

  it('signs in, stays so after a restart, and signs out', async () => {
    const { phone, session } = await signedIn()
    expect(session()).toMatchObject({ mode: 'signed-in', signIns: 1, notice: null })
    await phone.store.setItem(WEEK, 'made-up')

    const second = open(phone)
    await second.session().restore()
    expect(second.session().mode).toBe('signed-in')

    await second.session().signOut()
    expect(second.session()).toMatchObject({
      mode: 'signed-out',
      notice: null,
      signingOut: false,
    })
    expect(phone.store.entries.size).toBe(0)
    expect(phone.secure.entries.size).toBe(0)
    expect(phone.server.liveSignIns()).toBe(0)
  })

  it('says while it signs in, and while it signs out', async () => {
    const phone = createFakePhone()
    const { session } = open(phone)
    await session().restore()
    const signingIn = session().signIn()
    expect(session().signingIn).toBe(true)
    await signingIn
    expect(session().signingIn).toBe(false)

    const signingOut = session().signOut()
    expect(session()).toMatchObject({ mode: 'signed-in', signingOut: true })
    await Promise.all([signingOut, session().signOut()])
    expect(session()).toMatchObject({ mode: 'signed-out', signingOut: false })
  })

  it('stays "starting" while the keychain is locked, and reads it later', async () => {
    const { phone } = await signedIn()
    const { session } = open(phone)
    phone.secure.locked = true
    await session().restore()
    expect(session().mode).toBe('starting')
    phone.secure.locked = false
    await session().restore()
    expect(session().mode).toBe('signed-in')
    await session().restore()
    expect(session().mode).toBe('signed-in')
  })

  it('counts the reads that failed, and lets the person sign in anew instead', async () => {
    const { phone } = await signedIn()
    const { session } = open(phone)
    phone.secure.locked = true
    expect(session().unreadable).toBe(0)
    await session().restore()
    await session().restore()
    expect(session()).toMatchObject({ mode: 'starting', unreadable: 2 })

    session().startOver()
    expect(session()).toMatchObject({ mode: 'signed-out', notice: null })
    phone.secure.locked = false
    await session().signIn()
    expect(session().mode).toBe('signed-in')
    session().startOver()
    expect(session().mode).toBe('signed-in')
  })

  it('removes at the start what could not be removed at sign-out', async () => {
    const { phone, session } = await signedIn()
    await phone.store.setItem(WEEK, 'made-up')
    phone.store.locked = true
    await session().signOut()
    phone.store.locked = false
    expect(phone.store.entries.size).toBe(1)

    const second = open(phone)
    await second.session().restore()
    // Nobody waits for it: the sign-in screen is there already.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(second.session().mode).toBe('signed-out')
    expect(phone.store.entries.size).toBe(0)
  })

  it('opens the demo without the keychain', async () => {
    const phone = createFakePhone()
    await open(phone).session().startDemo()
    const { session, getSignedIn } = open(phone)
    await session().restore()
    expect(session().mode).toBe('demo')
    expect(getSignedIn).not.toHaveBeenCalled()
  })

  it('keeps a choice made while the keychain was read', async () => {
    const { phone } = await signedIn()
    const { session, app } = open(phone)
    const restore = app.auth.session.restore
    jest.spyOn(app.auth.session, 'restore').mockImplementation(async () => {
      await session().startDemo()
      return restore()
    })
    await session().restore()
    expect(session().mode).toBe('demo')
  })

  it('finishes with the link after the browser was closed, once', async () => {
    const phone = createFakePhone()
    const opened = open(phone)
    const { session } = opened
    await session().restore()
    const link = await linkToCome(phone, opened)
    expect(session()).toMatchObject({ mode: 'signed-out', signingIn: false, notice: null })

    const answers = await Promise.all([
      session().completeFromLink(link),
      session().completeFromLink(link),
    ])
    expect(answers).toEqual(['signed_in', 'ignored'])
    expect(session()).toMatchObject({ mode: 'signed-in', signIns: 1, signingIn: false })
  })

  it('is busy until both ways of the redirect are done', async () => {
    const phone = createFakePhone()
    const opened = open(phone)
    const { session } = opened
    await session().restore()
    const link = await linkToCome(phone, opened)
    const release = phone.server.holdAnswers()
    const first = session().completeFromLink(link)
    await session().completeFromLink(link)
    expect(session().signingIn).toBe(true)
    release()
    await first
    expect(session().signingIn).toBe(false)
  })

  it('leaves the demo behind when a sign-in finishes in it', async () => {
    const phone = createFakePhone()
    const opened = open(phone)
    const { session } = opened
    const link = await linkToCome(phone, opened)
    await session().startDemo()
    await session().completeFromLink(link)
    expect(session().mode).toBe('signed-in')
    expect(phone.store.entries.size).toBe(0)
  })

  it('counts a sign-in over another one, so that the next person gets new data', async () => {
    const { phone, session } = await signedIn()
    const link = await linkToCome(phone, { session })
    await session().completeFromLink(link)
    expect(session()).toMatchObject({ mode: 'signed-in', signIns: 2 })
  })

  it('says why a sign-in failed, until the next try', async () => {
    const phone = createFakePhone()
    const { session } = open(phone)
    await session().restore()
    phone.server.next('offline')
    await session().signIn()
    expect(session()).toMatchObject({ mode: 'signed-out', notice: { kind: 'offline' } })
    phone.browser.open = async () => ({ type: 'cancel' })
    await session().signIn()
    expect(session().notice).toBeNull()

    phone.browser.open = () => Promise.reject(new Error('none'))
    await session().signIn()
    expect(session().notice).toEqual({ kind: 'no_browser' })
    await session().startDemo()
    expect(session().notice).toBeNull()
  })

  it('says nothing about a failed link to someone who is signed in', async () => {
    const { phone, session } = await signedIn()
    const link = await linkToCome(phone, { session })
    phone.server.next('offline')
    expect(await session().completeFromLink(link)).toBe('offline')
    expect(session()).toMatchObject({ mode: 'signed-in', notice: null })
  })

  it('notices when a failed sign-in ended the one before it', async () => {
    const phone = createFakePhone()
    let clears = 0
    const { session } = open(phone, (real) => ({
      ...real,
      clearData: () => (++clears === 4 ? Promise.reject(new Error('disk')) : real.clearData()),
    }))
    await session().restore()
    clears = 0
    await session().signIn()
    expect(clears).toBe(2)
    const link = await linkToCome(phone, { session })
    expect(await session().completeFromLink(link)).toBe('storage')
    expect(session()).toMatchObject({ mode: 'signed-out', notice: { kind: 'storage' } })
  })

  it('goes back to signed out when the server ended the sign-in, and says so', async () => {
    const { phone, session, app } = await signedIn()
    await phone.store.setItem(WEEK, 'made-up')
    jest.spyOn(phone.server, 'accepts').mockReturnValue(false)
    phone.server.next({ status: 400, headers: { get: () => null }, text: async () => ENDED })
    await app.openData().source.getProfile()
    expect(session()).toMatchObject({ mode: 'signed-out', notice: { kind: 'ended' } })
    await app.clearData()
    expect(phone.store.entries.size).toBe(0)
  })

  it('does not disturb the demo when a sign-in ends', async () => {
    const { phone, session, app } = await signedIn()
    await session().startDemo()
    jest.spyOn(phone.server, 'accepts').mockReturnValue(false)
    phone.server.next({ status: 400, headers: { get: () => null }, text: async () => ENDED })
    await app.openData().source.getProfile()
    expect(session()).toMatchObject({ mode: 'demo', notice: null })
  })

  it('says when the server was not told, and when something stays on the phone', async () => {
    const { phone, session } = await signedIn()
    phone.server.next('offline')
    phone.store.locked = true
    await session().signOut()
    expect(session()).toMatchObject({
      mode: 'signed-out',
      notice: { kind: 'signed_out', revoked: false, wiped: false },
    })
  })

  it('stays signed in when a hook keeps the person', async () => {
    const phone = createFakePhone()
    const { session } = open(phone, ({ auth, ...rest }) => ({
      ...rest,
      auth: { ...auth, session: { ...auth.session, signOut: async () => ({ kind: 'kept' }) } },
    }))
    await session().restore()
    await session().signIn()
    await session().signOut()
    expect(session()).toMatchObject({ mode: 'signed-in', signingOut: false, notice: null })
  })

  it('keeps a sign-in that finished while the one before was signed out', async () => {
    const { session, app } = await signedIn()
    const signOut = app.auth.session.signOut
    jest.spyOn(app.auth.session, 'signOut').mockImplementation(async (needs) => {
      const result = await signOut(needs)
      await session().signIn()
      return result
    })
    await session().signOut()
    expect(session()).toMatchObject({ mode: 'signed-in', signIns: 2, signingOut: false })
  })
})
