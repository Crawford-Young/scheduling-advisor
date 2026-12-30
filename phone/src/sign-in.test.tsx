import 'react-native-gesture-handler/jestSetup'
import { act, screen, userEvent } from '@testing-library/react-native'
import { useFonts } from 'expo-font'
import { router } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import * as SplashScreen from 'expo-splash-screen'
import { useState } from 'react'
import { Alert, AppState } from 'react-native'

import { reply } from '@/auth/testing'
import { createSessionStore, type Session } from '@/data/session-store'
import type { SignedIn } from '@/data/signed-in'
import { createFakePhone, PROFILE, type FakePhone } from '@/data/testing'

// The router's stand-in leaves out what the gestures of the calendar ask for.
Object.assign(jest.requireMock<object>('react-native-reanimated'), { isSharedValue: () => false })

let mockApp: SignedIn
let mockSession: ReturnType<typeof createSessionStore>
let mockLink: string | null

jest.mock('expo-font', () => ({
  ...jest.requireActual<typeof import('expo-font')>('expo-font'),
  useFonts: jest.fn(),
}))
jest.mock('expo-splash-screen', () => ({ preventAutoHideAsync: jest.fn(), hideAsync: jest.fn() }))
jest.mock('@/auth/phone-auth', () => ({ getPhoneAuth: jest.fn() }))
jest.mock('@/data/signed-in', () => ({
  ...jest.requireActual<typeof import('@/data/signed-in')>('@/data/signed-in'),
  getSignedIn: () => mockApp,
}))
jest.mock('@/data/session-store', () => ({
  ...jest.requireActual<typeof import('@/data/session-store')>('@/data/session-store'),
  useSession: (read: (session: Session) => unknown = (session) => session) => mockSession(read),
}))

const ENDED = reply(400, { error: 'invalid_grant' })
const DAY_MS = 86_400_000
const ZONE = 'Etc/UTC'
const FOREIGN = 'dev.crawfordyoung.cybond:/oauth/callback?code=made-up'
let phone: FakePhone

/** Long enough for storage, the servers and one retry. */
async function settle(): Promise<void> {
  // In steps, because what a screen starts once it is drawn begins only after an `act`.
  for (let step = 0; step < 3; step += 1) {
    await act(() => jest.advanceTimersByTimeAsync(1_000))
  }
}

/** A new start of the app, on the phone as it is. */
async function openApp(initialUrl = '/'): Promise<Awaited<ReturnType<typeof renderRouter>>> {
  mockApp = phone.start()
  mockSession = createSessionStore(phone.store, () => mockApp)
  const app = await renderRouter('./src/app', { initialUrl })
  await settle()
  return app
}

/** What the API has for a person: one event, today or some days from now. */
function giveWeek(name: string, title: string, inDays = 0): void {
  const day = new Date(Date.now() + inDays * DAY_MS).toISOString().slice(0, 10)
  const event = {
    id: title,
    title,
    startAt: `${day}T12:00:00.000Z`,
    endAt: `${day}T12:30:00.000Z`,
    localDate: day,
    allDay: false,
    status: 'pending',
    location: null,
    seriesId: null,
    tracked: false,
    fixed: false,
    hasPlan: false,
    checkIn: null,
    color: null,
    colorHex: null,
  }
  phone.answers.set('/profile', () => reply(200, { ...PROFILE, name }))
  phone.answers.set('/schedule', (query) => {
    const [from, to] = [query.get('from')!, query.get('to')!]
    const events = from <= day && day <= to ? [event] : []
    return reply(200, { timeZone: ZONE, from, to, events, truncated: false })
  })
  phone.answers.set('/habits', () =>
    reply(200, { timeZone: ZONE, weekStart: day, weekEnd: day, habits: [] }),
  )
}

async function press(name: string | RegExp): Promise<void> {
  await userEvent.press(screen.getByRole('button', { name }))
  await settle()
}

async function signIn(): Promise<void> {
  await press('Sign in with Cybond')
}

async function signOut(): Promise<void> {
  jest.spyOn(Alert, 'alert').mockImplementationOnce((_title, _message, buttons) => {
    buttons?.find(({ text }) => text === 'Sign out')?.onPress?.()
  })
  await press(/^Me, tab/)
  await press('Sign out')
}

/** The browser was closed, and the redirect is still to come. */
async function linkToCome(): Promise<string> {
  phone.browser.open = async () => ({ type: 'dismiss' })
  await signIn()
  return phone.allow(phone.pages.at(-1)!)
}

/** The same while someone is signed in, where no button starts it. */
async function secondToCome(): Promise<string> {
  phone.browser.open = async () => ({ type: 'dismiss' })
  await act(() => mockSession.getState().signIn())
  return phone.allow(phone.pages.at(-1)!)
}

/** Android brings the redirect: the phone keeps the link, and the router goes to its route. */
async function follow(link: string): Promise<void> {
  mockLink = link
  await act(() => router.push('/oauth/callback'))
  await settle()
}

const onSignIn = () => screen.queryByRole('button', { name: 'Sign in with Cybond' })
const onToday = () => screen.queryByRole('button', { name: /^Today, tab/ })

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  jest.mocked(useFonts).mockReturnValue([true, null])
  phone = createFakePhone()
  giveWeek('Sam', 'Lunch with Kim')
  mockLink = null
  // The router's test helper has its own mock of expo-linking, which these are part of.
  Object.assign(jest.requireMock<object>('expo-linking'), {
    useLinkingURL: () => useState(mockLink)[0],
    clearInitialURL: () => {
      mockLink = null
    },
  })
  Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' })
})
afterEach(() => jest.restoreAllMocks())

it('signs in through the browser and shows the person their own day', async () => {
  await openApp()
  expect(onToday()).toBeNull()

  await signIn()

  expect(onSignIn()).toBeNull()
  expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
  expect(screen.queryByText('Demo')).toBeNull()
  await press(/^Me, tab/)
  expect(screen.getByText('Sam')).toBeOnTheScreen()
})

it('is still signed in after a restart, also without a network', async () => {
  await openApp()
  await signIn()
  await screen.unmount()

  phone.answers.clear()
  await openApp()

  expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
})

it('says what to do after the person refused', async () => {
  await openApp()
  phone.browser.open = async (url) => {
    const link = new URL(phone.allow(new URL(url)))
    link.searchParams.delete('code')
    link.searchParams.set('error', 'access_denied')
    return { type: 'success', url: link.toString() }
  }
  await signIn()
  expect(screen.getByText(/^You did not allow the connection/)).toBeOnTheScreen()
  expect(onSignIn()).toBeEnabled()
})

it('says nothing when the person closed the browser', async () => {
  await openApp()
  await linkToCome()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(onSignIn()).toBeEnabled()
})

it('says that Cybond could not be reached', async () => {
  await openApp()
  phone.server.next('offline')
  await signIn()
  expect(screen.getByText(/^Cybond could not be reached/)).toBeOnTheScreen()
})

it('signs out, and says when Cybond was not told', async () => {
  await openApp()
  await signIn()
  phone.server.next('offline')

  await signOut()

  expect(onToday()).toBeNull()
  expect(onSignIn()).toBeEnabled()
  expect(screen.getByText(/Settings, Connected apps\.$/)).toBeOnTheScreen()
})

it('goes back to signing in when Cybond ended the sign-in', async () => {
  await openApp()
  await signIn()
  await screen.unmount()
  jest.spyOn(phone.server, 'accepts').mockReturnValue(false)
  phone.server.next(ENDED)

  await openApp()

  expect(onToday()).toBeNull()
  expect(screen.getByText('You were signed out. Sign in again.')).toBeOnTheScreen()
})

async function toNextWeek(): Promise<void> {
  await press(/^Calendar, tab/)
  await userEvent.press(screen.getByRole('radio', { name: 'Week' }))
  await settle()
  await press('Next week')
}

it('leaves nothing of the calendar when Cybond ends the sign-in while it is open', async () => {
  giveWeek('Sam', 'Lunch with Kim', 7)
  await openApp()
  await signIn()
  await toNextWeek()
  const accepts = jest.spyOn(phone.server, 'accepts').mockReturnValue(false)
  phone.server.next(ENDED)
  await press(/^Lunch with Kim/)
  expect(screen.getByText('You were signed out. Sign in again.')).toBeOnTheScreen()
  expect(screen.queryByText('Lunch with Kim')).toBeNull()

  accepts.mockRestore()
  giveWeek('Alex', 'Dentist', 7)
  await signIn()
  const release = phone.holdApi()
  await toNextWeek()
  expect(screen.queryByText('Lunch with Kim')).toBeNull()
  release()
  await settle()
  expect(screen.getByRole('button', { name: /^Dentist/ })).toBeOnTheScreen()
  expect(screen.queryByText('Lunch with Kim')).toBeNull()
  expect(JSON.stringify([...phone.store.entries])).not.toContain('Lunch with Kim')
})

it('has none of the weeks the one before looked at in the calendar', async () => {
  giveWeek('Sam', 'Lunch with Kim', 7)
  await openApp()
  await signIn()
  await toNextWeek()
  expect(screen.getByRole('button', { name: /^Lunch with Kim/ })).toBeOnTheScreen()
  await signOut()

  giveWeek('Alex', 'Dentist', 7)
  await signIn()
  const release = phone.holdApi()
  await toNextWeek()
  expect(screen.queryByRole('button', { name: /^Lunch with Kim/ })).toBeNull()
  release()
  await settle()
  expect(screen.queryByRole('button', { name: /^Lunch with Kim/ })).toBeNull()
  expect(screen.getByRole('button', { name: /^Dentist/ })).toBeOnTheScreen()
})

it('never shows the next person anything of the one before', async () => {
  await openApp()
  await signIn()
  expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
  // Still on its way when Sam leaves.
  const releaseSam = phone.holdApi()
  void mockApp.openData().source.getProfile()
  await signOut()

  giveWeek('Alex', 'Dentist')
  const releaseAlex = phone.holdApi()
  await signIn()
  expect(onToday()).toBeOnTheScreen()
  expect(screen.queryByText('Lunch with Kim')).toBeNull()

  releaseSam()
  await settle()
  expect(screen.queryByText('Lunch with Kim')).toBeNull()
  releaseAlex()
  await settle()
  expect(screen.getByText('Dentist')).toBeOnTheScreen()
  expect(screen.queryByText('Lunch with Kim')).toBeNull()
  expect(JSON.stringify([...phone.store.entries])).not.toContain('Lunch with Kim')
})

describe('the link that Android hands to the app', () => {
  it('signs in after the app was closed behind the browser', async () => {
    await openApp()
    const link = await linkToCome()
    await screen.unmount()

    mockLink = link
    await openApp(link)

    expect(screen.queryByText('Signing you in…')).toBeNull()
    expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
  })

  it('says that it is at work, and keeps the code out of the router', async () => {
    await openApp()
    const link = await linkToCome()
    await screen.unmount()
    const release = phone.server.holdAnswers()

    mockLink = link
    const app = await openApp(link)

    expect(screen.getByText('Signing you in…')).toBeOnTheScreen()
    expect(mockLink).toBeNull()
    const code = new URL(link).searchParams.get('code')!
    expect(JSON.stringify(app.getRouterState())).not.toContain(code)
    release()
    await settle()
    expect(onToday()).toBeOnTheScreen()
  })

  it('signs in over the sign-in screen, which is gone afterwards', async () => {
    await openApp()
    await follow(await linkToCome())
    expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
    expect(router.canGoBack()).toBe(false)
  })

  it('gives the next person their own day when it comes over the one before', async () => {
    await openApp()
    await signIn()
    expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
    const link = await secondToCome()
    await act(() => router.push('/session/made-up'))
    giveWeek('Alex', 'Dentist')

    await follow(link)

    expect(onToday()).toBeSelected()
    expect(screen.getByText('Dentist')).toBeOnTheScreen()
    expect(screen.queryByText('Lunch with Kim')).toBeNull()
    expect(screen.queryByRole('header', { name: 'Session' })).toBeNull()
    expect(router.canGoBack()).toBe(false)
  })

  it('goes to Today when the browser brings the same answer over the person before', async () => {
    await openApp()
    await signIn()
    await act(() => router.push('/session/made-up'))
    giveWeek('Alex', 'Dentist')
    const release = phone.server.holdAnswers()
    phone.browser.open = async (url) => ({ type: 'success', url: phone.allow(new URL(url)) })
    await act(async () => void mockSession.getState().signIn())
    await follow(phone.allow(phone.pages.at(-1)!))
    release()
    await settle()
    expect(onToday()).toBeSelected()
    expect(screen.getByText('Dentist')).toBeOnTheScreen()
  })

  it.each(['not ours', 'used already'])(
    'leaves a signed-in person where they were when it is %s',
    async (which) => {
      await openApp()
      await signIn()
      const used = await secondToCome()
      await follow(used)
      await act(() => router.push('/session/made-up'))

      await follow(which === 'not ours' ? FOREIGN : used)

      expect(screen.getByRole('header', { name: 'Session' })).toBeOnTheScreen()
      await press('Go back')
      expect(onToday()).toBeSelected()
    },
  )

  it('opens Today for a signed-in person when it is not ours and nothing is under it', async () => {
    await openApp()
    await signIn()
    await screen.unmount()
    mockLink = FOREIGN
    await openApp(FOREIGN)
    expect(onToday()).toBeSelected()
    expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
  })

  it('says nothing about a link that is not ours, and the real one still signs in', async () => {
    await openApp()
    const link = await linkToCome()
    await follow(FOREIGN)
    expect(onSignIn()).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
    await follow(link)
    expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
  })

  it('waits for the browser when that got the same answer first', async () => {
    await openApp()
    const release = phone.server.holdAnswers()
    await signIn()
    await follow(phone.allow(phone.pages.at(-1)!))
    expect(screen.getByText('Signing you in…')).toBeOnTheScreen()
    release()
    await settle()
    expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
  })

  it('goes back to signing in with the reason when it fails', async () => {
    await openApp()
    const link = await linkToCome()
    phone.server.next('offline')
    await follow(link)
    expect(onSignIn()).toBeEnabled()
    expect(screen.getByText(/^Cybond could not be reached/)).toBeOnTheScreen()
  })

  it('goes to the sign-in screen when nothing is under it', async () => {
    mockLink = FOREIGN
    await openApp(FOREIGN)
    expect(onSignIn()).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('leaves the demo where it was when the link is not ours', async () => {
    await openApp()
    await press('Try the demo')
    await press(/^Calendar, tab/)
    await follow(FOREIGN)
    expect(screen.getByRole('radio', { name: 'Day' })).toBeOnTheScreen()
    await act(() => router.push('/session/made-up'))
    await follow(FOREIGN)
    expect(screen.getByRole('header', { name: 'Session' })).toBeOnTheScreen()
  })

  it('opens the demo when there is no link at all and nothing under it', async () => {
    await openApp()
    await press('Try the demo')
    await screen.unmount()
    await openApp('/oauth/callback')
    expect(onToday()).toBeOnTheScreen()
  })
})

describe('a keychain that does not open', () => {
  async function openLocked(): Promise<void> {
    await openApp()
    await signIn()
    await screen.unmount()
    jest.mocked(SplashScreen.hideAsync).mockClear()
    phone.secure.locked = true
    await openApp()
  }

  it('is no dead end: the person can try again', async () => {
    await openLocked()
    expect(SplashScreen.hideAsync).toHaveBeenCalled()
    expect(screen.getByRole('header', { name: "Can't read your sign-in" })).toBeOnTheScreen()
    await press('Try again')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()

    phone.secure.locked = false
    await press('Try again')

    expect(screen.getByText('Lunch with Kim')).toBeOnTheScreen()
  })

  it('is no dead end: the person can sign in again', async () => {
    await openLocked()
    await press('Sign in again')
    expect(onSignIn()).toBeEnabled()
  })
})

describe('check-ins that are not sent yet', () => {
  const EARLIER = /^There are check-ins on this phone from before you signed in\./
  const WAITING = '1 check-in waits to be sent.'
  let sent: string[]

  const goOffline = (): void => {
    phone.onSave = () => {
      throw new Error('no network')
    }
  }
  const goOnline = (): void => {
    phone.onSave = (path, token) => void sent.push(`${path} ${token}`)
  }
  const checkIn = (eventId: string) =>
    act(async () => {
      await mockApp.openData().queue.enqueue(eventId, { kind: 'day', answer: 'did' })
    })
  const leave = () => screen.queryByRole('button', { name: 'Sign out and delete them' })

  beforeEach(async () => {
    sent = []
    goOffline()
    await openApp()
    await signIn()
  })

  describe('at a sign-out', () => {
    beforeEach(async () => {
      await checkIn('run')
      await signOut()
      expect(screen.getByText(WAITING)).toBeOnTheScreen()
    })

    it('are deleted when the person says so', async () => {
      await press('Sign out and delete them')
      expect(onSignIn()).toBeEnabled()
      expect(leave()).toBeNull()

      goOnline()
      await signIn()
      expect(screen.queryByText(EARLIER)).toBeNull()
      expect(sent).toEqual([])
    })

    it('are sent by another try, which signs out', async () => {
      goOnline()
      await press('Try again')
      expect(onSignIn()).toBeEnabled()
      expect(sent).toEqual(['/events/run/check-in access-1'])
    })

    it('keep the person signed in, with a line on Me', async () => {
      await press('Stay signed in')
      expect(leave()).toBeNull()
      expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled()
      expect(screen.getByText('1 check-in waits to be sent')).toBeOnTheScreen()
      await checkIn('swim')
      expect(screen.getByText('2 check-ins wait to be sent')).toBeOnTheScreen()

      goOnline()
      await act(() => mockApp.openData().queue.flush({ retryNow: true }))
      expect(screen.queryByText(/to be sent$/)).toBeNull()
    })

    it('are asked about on every screen', async () => {
      await act(() => router.navigate('/'))
      expect(leave()).toBeOnTheScreen()
    })

    it('are asked about again when they could not be sent', async () => {
      await press('Try again')
      expect(screen.getByText('Tried again. This is still left.')).toBeOnTheScreen()
      expect(leave()).toBeEnabled()
    })

    it('go to the question of the next person when a newer sign-in lands', async () => {
      giveWeek('Alex', 'Dentist')
      goOnline()
      await act(() => mockSession.getState().signIn())
      await settle()
      expect(leave()).toBeNull()
      await press(/^Today, tab/)
      expect(screen.getByText('Dentist')).toBeOnTheScreen()
      expect(screen.getByText(EARLIER)).toBeOnTheScreen()
      expect(sent).toEqual([])
    })
  })

  it('are only ever "some" on Me when they cannot be read', async () => {
    await press(/^Me, tab/)
    expect(screen.queryByText(/check-in/)).toBeNull()
    const unreadable = ['made up', 'made up too']
    await act(() => mockApp.openData().queue.take({ waiting: [], refused: [], unreadable }))
    expect(screen.getByText("Some check-ins on this phone can't be read")).toBeOnTheScreen()
  })

  describe('from an earlier sign-in', () => {
    beforeEach(async () => {
      await checkIn('run')
      await act(() => mockSession.getState().signIn())
      await settle()
      expect(screen.getByText(EARLIER)).toBeOnTheScreen()
      goOnline()
    })

    it('are sent to this account after a yes', async () => {
      await press('Send')
      expect(screen.queryByText(EARLIER)).toBeNull()
      expect(sent).toEqual(['/events/run/check-in access-2'])
    })

    it('are sent at once, also when the last try failed a moment ago', async () => {
      goOffline()
      await checkIn('swim')
      // Two tries, so that the next would be a while off.
      await settle()
      await settle()
      goOnline()
      await press('Send')
      expect(sent.toSorted()).toEqual([
        '/events/run/check-in access-2',
        '/events/swim/check-in access-2',
      ])
    })

    it('are deleted after a no', async () => {
      await press('Delete')
      expect(screen.queryByText(EARLIER)).toBeNull()
      expect(sent).toEqual([])
      expect(JSON.stringify([...phone.store.entries])).not.toContain('cybond.check-ins')
    })

    it.each(['Send', 'Delete'])('stay a question when "%s" did not work', async (answer) => {
      phone.store.locked = true
      await press(answer)
      expect(screen.getByText(/^That did not work\./)).toBeOnTheScreen()
      phone.store.locked = false
      await press('Send')
      expect(screen.queryByText(EARLIER)).toBeNull()
      expect(sent).toEqual(['/events/run/check-in access-2'])
    })
  })
})
