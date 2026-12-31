import 'react-native-gesture-handler/jestSetup'
import { act, screen, userEvent, within } from '@testing-library/react-native'
import { focusManager, onlineManager } from '@tanstack/react-query'
import { router } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import { AccessibilityInfo, Alert, BackHandler, Platform } from 'react-native'

import { reply } from '@/auth/testing'
import { createSessionStore, type Session } from '@/data/session-store'
import type { SignedIn } from '@/data/signed-in'
import { createFakePhone, PROFILE, type FakePhone } from '@/data/testing'
import { storedListText } from '@/features/check-in-queue/stored-list'
import type { FetchResponse } from '@/api/transport'

let mockApp: SignedIn
let mockSession: ReturnType<typeof createSessionStore>

jest.mock('expo-font', () => ({
  ...jest.requireActual<typeof import('expo-font')>('expo-font'),
  useFonts: () => [true, null],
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
// The router's test library puts an empty module in its place. Nothing moves here.
Object.assign(jest.requireMock<object>('react-native-reanimated'), {
  useReducedMotion: () => true,
  isSharedValue: () => false,
})

interface Saved {
  readonly kind: 'day'
  readonly answer: 'did' | 'didnt'
  readonly note: string | null
  readonly checkedInAt: string
}

const ZONE = 'Etc/UTC'
const DAY = '2027-01-05'
const TOLD = 'Waiting to be sent'
const REFUSED = 'Check-in not accepted'
const SECOND = 1_000

let phone: FakePhone
/** What the server holds: a run at noon and a swim at one, two habits of three times a week. */
let held: Map<string, Saved>
/** Every check-in that reached the server, in order. */
let arrived: { readonly eventId: string; readonly checkIn: Saved }[]
let network: boolean
/** The server answers, but takes no check-in just now. */
let takesNone: boolean
/** The server's next answers to a check-in, before it keeps any. */
let answers: FetchResponse[]

const wait = (ms = SECOND): Promise<void> => act(() => jest.advanceTimersByTimeAsync(ms))

async function settle(): Promise<void> {
  for (let step = 0; step < 3; step += 1) await wait()
}

function eventOf(id: string, hour: number): object {
  const checkIn = held.get(id) ?? null
  return {
    id,
    title: id,
    startAt: `${DAY}T${hour}:00:00.000Z`,
    endAt: `${DAY}T${hour}:30:00.000Z`,
    localDate: DAY,
    allDay: false,
    status: checkIn?.answer === 'did' ? 'completed' : 'pending',
    location: null,
    seriesId: `${id}-habit`,
    tracked: true,
    fixed: false,
    hasPlan: false,
    checkIn,
    color: null,
    colorHex: null,
  }
}
const events = (): readonly object[] => [eventOf('Run', 11), eventOf('Swim', 12)]

function serve(path: string, body: (query: URLSearchParams) => object): void {
  phone.answers.set(path, (query) => {
    if (!network) throw new Error('No network')
    return reply(200, body(query))
  })
}

async function openApp(): Promise<Awaited<ReturnType<typeof renderRouter>>> {
  mockApp = phone.start()
  mockSession = createSessionStore(phone.store, () => mockApp)
  const app = await renderRouter('./src/app', { initialUrl: '/' })
  await settle()
  return app
}

async function press(name: string | RegExp): Promise<void> {
  await userEvent.press(screen.getByRole('button', { name }))
  await settle()
}

async function checkIn(title: string, answer = 'Did it'): Promise<void> {
  await press(`Check in, ${title}`)
  await userEvent.press(screen.getByRole('radio', { name: answer }))
  await press('Save')
}

async function goOffline(): Promise<void> {
  network = false
  await act(async () => onlineManager.setOnline(false))
}

async function comeOnline(): Promise<void> {
  network = true
  await act(async () => onlineManager.setOnline(true))
  await settle()
}

async function comeBack(): Promise<void> {
  await act(async () => focusManager.setFocused(false))
  await act(async () => focusManager.setFocused(true))
  await settle()
}

const has = (name: string | RegExp): boolean => screen.queryByRole('header', { name }) !== null
const step = (title: string) => within(screen.getByTestId(`step-${title}`))
/** What Today says of a habit's week. */
const count = (title: string, text: string): boolean =>
  step(title).queryByText(new RegExp(text)) !== null

beforeEach(async () => {
  jest.useFakeTimers({ now: new Date(`${DAY}T13:00:00.000Z`) })
  phone = createFakePhone()
  held = new Map()
  arrived = []
  answers = []
  network = true
  takesNone = false
  phone.onSave = (path, _token, body) => {
    if (!network) throw new Error('No network')
    const eventId = path.split('/').at(-2)!
    const saved = JSON.parse(body) as Saved
    arrived.push({ eventId, checkIn: saved })
    const other = takesNone ? reply(503) : answers.shift()
    if (other === undefined) held.set(eventId, { ...saved, note: saved.note ?? null })
    return other
  }
  serve('/profile', () => PROFILE)
  serve('/schedule', (query) => {
    const [from, to] = [query.get('from')!, query.get('to')!]
    return {
      timeZone: ZONE,
      from,
      to,
      events: from <= DAY && DAY <= to ? events() : [],
      truncated: false,
    }
  })
  serve('/habits', () => ({
    timeZone: ZONE,
    weekStart: '2027-01-03',
    weekEnd: '2027-01-09',
    habits: ['Run', 'Swim'].map((title) => ({
      id: `${title}-habit`,
      title,
      pattern: 'Every day',
      nextStartAt: null,
      weeklyTarget: 3,
      completedThisWeek: Number(held.get(title)?.answer === 'did'),
    })),
  }))
  for (const [index, id] of ['Run', 'Swim'].entries()) {
    serve(`/events/${id}`, () => {
      const { localDate: _, ...event } = eventOf(id, 11 + index) as Record<string, unknown>
      return { ...event, description: null, plan: null }
    })
  }
  await openApp()
  await press('Sign in with Cybond')
})

afterEach(() => {
  focusManager.setFocused(undefined)
  onlineManager.setOnline(true)
  jest.restoreAllMocks()
  jest.useRealTimers()
})

it('sends a check-in at once with a network, and Today counts it', async () => {
  expect(count('Run', '0 of 3')).toBe(true)
  await checkIn('Run')
  expect(arrived).toHaveLength(1)
  expect(screen.queryByText(/It will be sent/)).toBeNull()

  await press('Back to Today')
  expect(count('Run', '1 of 3')).toBe(true)
  expect(screen.queryByText(TOLD)).toBeNull()
})

it('keeps one made offline through a restart, and sends it once with the moment of the tap', async () => {
  await press('Check in, Run')
  await goOffline()
  await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
  const tappedAt = Date.now()
  await press('Save')
  expect(screen.getByText(/Saved on this phone/)).toBeOnTheScreen()
  await press('Back to Today')
  expect(count('Run', '1 of 3')).toBe(true)
  expect(step('Run').getByText(TOLD)).toBeOnTheScreen()
  expect(step('Swim').queryByText(TOLD)).toBeNull()

  await screen.unmount()
  await openApp()
  expect(count('Run', '1 of 3')).toBe(true)
  expect(step('Run').getByText(TOLD)).toBeOnTheScreen()
  expect(arrived).toEqual([])

  await comeOnline()
  await settle()
  expect(arrived).toHaveLength(1)
  expect(Math.abs(Date.parse(arrived[0]!.checkIn.checkedInAt) - tappedAt)).toBeLessThan(SECOND)
  expect(count('Run', '1 of 3')).toBe(true)
  expect(screen.queryByText(TOLD)).toBeNull()
})

it('puts a waiting one over every reload, and counts it on Habits too', async () => {
  takesNone = true
  await checkIn('Run')
  expect(screen.getByText(/Saved on this phone/)).toBeOnTheScreen()
  await press('Back to Today')
  await comeBack()
  await wait(61 * SECOND)
  await comeBack()
  // The server was asked again, and holds nothing.
  expect(held.size).toBe(0)
  expect(count('Run', '1 of 3')).toBe(true)

  await press(/^Habits, tab/)
  expect(screen.getByLabelText(/Run.*1 of 3/)).toBeOnTheScreen()
})

it('says in the event that one waits, and has its answer in the form', async () => {
  takesNone = true
  await checkIn('Run', "Didn't")
  await press('Back to Today')
  await act(async () => router.navigate('/session/Run'))
  await settle()
  expect(screen.getByRole('radio', { name: "Didn't" })).toBeChecked()
  expect(screen.getAllByText(TOLD).length).toBeGreaterThan(0)
})

it.each([
  ['the app comes to the front', () => comeBack()],
  ['the pause is over', () => wait(6 * SECOND)],
])('sends what waits when %s', async (_, happens) => {
  answers = [reply(503)]
  await press('Check in, Run')
  await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
  await userEvent.press(screen.getByRole('button', { name: 'Save' }))
  await wait(100)
  expect(arrived).toHaveLength(1)
  await happens()
  expect(arrived).toHaveLength(2)
  expect(arrived[1]).toEqual(arrived[0])
})

it('sends what waits on a pull to refresh', async () => {
  takesNone = true
  await checkIn('Run')
  await press('Back to Today')
  // The pauses get longer, so none ends by itself in the moment after this.
  await wait(150 * SECOND)
  const before = arrived.length
  const { refreshControl } = screen.getByTestId('today-scroll').props as {
    readonly refreshControl: { readonly props: { readonly onRefresh: () => void } }
  }
  await act(async () => refreshControl.props.onRefresh())
  await wait(100)
  expect(arrived).toHaveLength(before + 1)
})

it('shows a refused one with what was entered, then goes back to a Today loaded again', async () => {
  answers = [reply(409, { error: { code: 'plan_mismatch', message: 'No' } })]
  await checkIn('Run')
  expect(has(REFUSED)).toBe(true)
  expect(screen.getByText(/^The plan changed/)).toBeOnTheScreen()
  expect(screen.getByText('Did it')).toBeOnTheScreen()

  await press('OK')
  expect(has(REFUSED)).toBe(false)
  expect(count('Run', '0 of 3')).toBe(true)

  await screen.unmount()
  await openApp()
  expect(has(REFUSED)).toBe(false)
})

it('shows refusals wherever the person is, one at a time', async () => {
  takesNone = true
  await checkIn('Run')
  await press('Back to Today')
  await checkIn('Swim', "Didn't")
  await press('Back to Today')
  await press(/^Me, tab/)
  await goOffline()
  takesNone = false
  const no = reply(404, { error: { code: 'not_found', message: 'No' } })
  answers = [no, no]
  await comeOnline()

  expect(screen.getAllByRole('header', { name: REFUSED })).toHaveLength(1)
  expect(screen.getByText('This event is no longer in your calendar.')).toBeOnTheScreen()
  expect(screen.getByText('Run')).toBeOnTheScreen()
  await press('OK')
  expect(screen.getByText('Swim')).toBeOnTheScreen()
  await press('OK')
  expect(has(REFUSED)).toBe(false)
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeOnTheScreen()
})

it('names the exercises of a refused session after a restart, and why a newer one stays', async () => {
  const dose = { kind: 'sets', sets: 1, repsMin: 5, repsMax: 8, restSec: 60 }
  const items = [{ id: 'squat', name: 'Squat', dose, cues: [] }]
  serve('/events/Run', () => {
    const { localDate: _, ...event } = eventOf('Run', 11) as Record<string, unknown>
    const plan = { routes: [{ id: 'full', name: 'Full', items }] }
    return { ...event, hasPlan: true, description: null, plan }
  })
  const checkIn = {
    kind: 'session',
    routeId: 'full',
    results: [{ itemId: 'squat', status: 'done' }],
    checkedInAt: `${DAY}T12:00:00.000Z`,
  } as const
  const refused = [{ eventId: 'Run', checkIn, code: 'kept_newer' }] as const
  await screen.unmount()
  const text = storedListText({ waiting: [], refused, unreadable: [] })
  phone.store.entries.set('cybond.check-ins.signed-in', text)
  await openApp()

  expect(
    screen.getByText('A newer answer was already saved. Here is what you entered.'),
  ).toBeOnTheScreen()
  expect(screen.getByText('Squat')).toBeOnTheScreen()
})

it('answers "waiting" when the server takes long, and says a refusal afterwards', async () => {
  answers = [reply(409, { error: { code: 'no_start_time', message: 'No' } })]
  await press('Check in, Run')
  await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
  const release = phone.holdApi()
  await userEvent.press(screen.getByRole('button', { name: 'Save' }))
  await wait(5 * SECOND)
  expect(screen.getByText(/Saved on this phone/)).toBeOnTheScreen()

  release()
  await settle()
  expect(has(REFUSED)).toBe(true)
  await press('OK')
  // Under it is the event again, to be answered anew.
  expect(screen.getByRole('radio', { name: 'Did it' })).not.toBeChecked()
  await press('Back')
  expect(count('Run', '0 of 3')).toBe(true)
})

it('leaves alone what the person opened after leaving a form that was still saving', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
  // Loaded before, as it opens while the API gives no answer.
  await press('Check in, Swim')
  await press('Back')
  await press('Check in, Run')
  await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
  answers = [reply(404, { error: { code: 'not_found', message: 'No' } })]
  const release = phone.holdApi()
  await userEvent.press(screen.getByRole('button', { name: 'Save' }))
  await wait(100)
  await userEvent.press(screen.getByRole('button', { name: 'Back' }))
  expect(alert.mock.calls.at(-1)?.[0]).toBe('Still saving')
  await act(async () => void alert.mock.calls.at(-1)?.[2]?.[1]?.onPress?.())
  await wait(100)
  await userEvent.press(screen.getByRole('button', { name: 'Check in, Swim' }))
  await wait(100)
  await userEvent.press(screen.getByRole('radio', { name: "Didn't" }))

  release()
  await settle()
  expect(screen.getByText('This event is no longer in your calendar.')).toBeOnTheScreen()
  await press('OK')
  expect(has('Check in')).toBe(true)
  expect(screen.getByRole('radio', { name: "Didn't" })).toBeChecked()
  expect(arrived.map(({ eventId }) => eventId)).toEqual(['Run'])
})

it('closes the one refused late, and not the session a reminder opened above it', async () => {
  await press('Check in, Swim')
  await press('Back')
  await press('Check in, Run')
  await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
  answers = [reply(404, { error: { code: 'not_found', message: 'No' } })]
  const release = phone.holdApi()
  await userEvent.press(screen.getByRole('button', { name: 'Save' }))
  await wait(100)
  await act(async () => router.push('/session/Swim'))
  await userEvent.press(screen.getByRole('radio', { name: "Didn't" }))

  release()
  await settle()
  await press('OK')
  expect(screen).toHavePathname('/session/Swim')
  expect(screen.getByRole('radio', { name: "Didn't" })).toBeChecked()
  await userEvent.press(screen.getByRole('radio', { name: "Didn't" }))
  await press('Save')
  await press('Back to Today')
  expect(screen).toHavePathname('/')
})

describe('a sign-out that sends what waits', () => {
  const ASKED = 'Some check-ins are only on this phone'
  const refusal = reply(404, { error: { code: 'not_found', message: 'No' } })

  async function signOut(): Promise<void> {
    jest.spyOn(Alert, 'alert').mockImplementationOnce((_title, _message, buttons) => {
      buttons?.find(({ text }) => text === 'Sign out')?.onPress?.()
    })
    await press(/^Me, tab/)
    await press('Sign out')
  }

  /** Both are tried again only after a pause, so it is the sign-out that sends them. */
  async function signOutWithBothWaiting(run?: FetchResponse): Promise<void> {
    takesNone = true
    await checkIn('Run')
    await press('Back to Today')
    await checkIn('Swim')
    await press('Back to Today')
    takesNone = false
    arrived = []
    const keep = phone.onSave!
    phone.onSave = (path, token, body) => {
      if (path.includes('/Swim/')) return reply(503)
      return run ?? keep(path, token, body)
    }
    await signOut()
    expect(has(ASKED)).toBe(true)
  }

  it('has the sent one on Today when the person stays after all', async () => {
    await signOutWithBothWaiting()
    expect(arrived.map(({ eventId }) => eventId)).toEqual(['Run'])
    await press('Stay signed in')
    await press(/^Today, tab/)

    expect(count('Run', '1 of 3')).toBe(true)
    expect(step('Run').queryByText(TOLD)).toBeNull()
    expect(step('Swim').getByText(TOLD)).toBeOnTheScreen()
  })

  it('shows a refusal only after its question, when the person stays', async () => {
    await signOutWithBothWaiting(refusal)
    expect(has(REFUSED)).toBe(false)

    await press('Stay signed in')
    expect(has(ASKED)).toBe(false)
    expect(has(REFUSED)).toBe(true)
  })

  it('drops a refused yes or no without a word', async () => {
    takesNone = true
    await checkIn('Run')
    await press('Back to Today')
    takesNone = false
    answers = [refusal]
    await signOut()
    expect(answers).toEqual([])
    expect(has(REFUSED)).toBe(false)

    await press('Sign in with Cybond')
    expect(count('Run', '0 of 3')).toBe(true)
    expect(has(REFUSED)).toBe(false)
  })
})

describe('on the calendar', () => {
  const no = reply(404, { error: { code: 'not_found', message: 'No' } })

  it('checks in from the details, and counts it while it waits', async () => {
    await press(/^Calendar, tab/)
    await userEvent.press(screen.getByRole('radio', { name: 'Agenda' }))
    await settle()
    expect(screen.getByRole('button', { name: /^Run/ })).toHaveTextContent(/0 of 3/)
    await press(/^Run/)
    await goOffline()
    await press('Check in')
    await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
    await press('Save')
    await press('Back to Today')
    await press(/^Calendar, tab/)
    expect(screen.getByRole('button', { name: /^Run/ })).toHaveTextContent(/1 of 3/)

    await comeOnline()
    expect(arrived.map(({ eventId }) => eventId)).toEqual(['Run'])
    expect(screen.getByRole('button', { name: /^Run/ })).toHaveTextContent(/1 of 3/)
  })

  it.each([
    ['details screen', /^Run/],
    ['month', /choose a date$/],
  ])('shows a refusal only once the %s is closed', async (_what, open) => {
    takesNone = true
    await checkIn('Run')
    await press('Back to Today')
    await press(/^Calendar, tab/)
    await press(open)
    takesNone = false
    answers = [no]
    arrived = []
    await comeBack()

    expect(arrived).toHaveLength(1)
    expect(has(REFUSED)).toBe(false)
    await press('Close')
    expect(has(REFUSED)).toBe(true)
  })

  it('asks about a sign-out only once the details are closed', async () => {
    takesNone = true
    await checkIn('Run')
    await press('Back to Today')
    const release = phone.holdApi()
    jest.spyOn(Alert, 'alert').mockImplementationOnce((_title, _message, buttons) => {
      buttons?.find(({ text }) => text === 'Sign out')?.onPress?.()
    })
    await press(/^Me, tab/)
    await press('Sign out')
    await press(/^Calendar, tab/)
    await press(/^Run/)
    await wait(10 * SECOND)

    const asked = 'Some check-ins are only on this phone'
    expect(has(asked)).toBe(false)
    await press('Close')
    expect(has(asked)).toBe(true)
    release()
  })
})

it('says when the phone could not keep it, and keeps the form', async () => {
  await press('Check in, Run')
  await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
  phone.store.locked = true
  await press('Save')
  expect(screen.getByText(/^This phone couldn't save it/)).toBeOnTheScreen()
  expect(arrived).toEqual([])
  phone.store.locked = false
  await press('Save')
  expect(arrived).toHaveLength(1)
})

it('never sends or keeps a check-in of the demo', async () => {
  const signOut = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
    buttons?.find(({ text }) => text === 'Sign out')?.onPress?.()
  })
  await press(/^Me, tab/)
  await press('Sign out')
  expect(signOut).toHaveBeenCalled()
  // Late enough for something to be left to check in.
  jest.setSystemTime(new Date(2027, 0, 5, 20, 40))
  await act(() => mockSession.getState().startDemo())
  await settle()
  await act(async () => router.navigate('/'))
  await settle()
  await userEvent.press(screen.getAllByRole('button', { name: /^Check in, / })[0]!)
  await settle()
  await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
  await press('Save')
  expect(screen.queryByText(/Saved on this phone/)).toBeNull()
  expect(arrived).toEqual([])
  expect([...phone.store.entries.keys()].filter((key) => key.includes('check-ins'))).toEqual([])
})

const no = (code = 'plan_mismatch'): FetchResponse => reply(409, { error: { code, message: 'No' } })
const NEVER = new Promise<never>(() => undefined)

/** Both wait, and the network is back once `comeOnline` is called. */
async function leaveBothWaiting(): Promise<void> {
  takesNone = true
  await checkIn('Run')
  await press('Back to Today')
  await checkIn('Swim')
  await press('Back to Today')
  await goOffline()
  takesNone = false
}

/** Run is answered; the request for Swim never is. */
function letSwimHang(): void {
  const answer = phone.onSave!
  phone.onSave = (path, token, body) =>
    path.includes('/Swim/') ? NEVER : answer(path, token, body)
}

function planned(id: string, name: string): void {
  const dose = { kind: 'sets', sets: 1, repsMin: 5, repsMax: 8, restSec: 60 }
  const items = [{ id: name.toLowerCase(), name, dose, cues: [] }]
  serve(`/events/${id}`, () => {
    const { localDate: _, ...event } = eventOf(id, 11) as Record<string, unknown>
    const plan = { routes: [{ id: 'full', name: 'Full', items }] }
    return { ...event, hasPlan: true, description: null, plan }
  })
}

/** Presses Android's back button: the last one that listens is asked first. */
function listenForBack(): () => Promise<void> {
  jest.replaceProperty(Platform, 'OS', 'android')
  const handlers: Parameters<typeof BackHandler.addEventListener>[1][] = []
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_, handler) => {
    handlers.push(handler)
    return { remove: () => void handlers.splice(handlers.indexOf(handler), 1) }
  })
  return async () => {
    await act(async () => void handlers.at(-1)?.({} as never))
    await settle()
  }
}

describe('the done screen of one that waited', () => {
  async function finishOffline(): Promise<void> {
    await press('Check in, Run')
    await goOffline()
    await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
    await press('Save')
    expect(
      screen.getByText('Saved on this phone. It will be sent as soon as it can be.'),
    ).toBeOnTheScreen()
  }

  it('says that it is saved once it was sent', async () => {
    await finishOffline()
    await comeOnline()
    expect(screen.getByText('Your check-in is saved.')).toBeOnTheScreen()
    expect(screen.queryByText(/Saved on this phone/)).toBeNull()
  })

  it('says that a newer one stays when the server had one', async () => {
    await finishOffline()
    const theirs = { kind: 'day', answer: 'didnt', note: null, checkedInAt: `${DAY}T13:30:00.000Z` }
    held.set('Run', theirs as Saved)
    answers = [reply(200, { outcome: 'kept_newer', checkIn: theirs })]
    await comeOnline()
    expect(screen.getByText(/already had a newer check-in/)).toBeOnTheScreen()
    expect(has('Checked in')).toBe(true)
  })

  it('makes room for the event as loaded again when it was refused', async () => {
    const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear()
    await finishOffline()
    planned('Run', 'Squat')
    answers = [no()]
    await comeOnline()
    expect(has(REFUSED)).toBe(true)
    expect(said).not.toHaveBeenCalledWith('Your check-in is saved.')
    expect(
      screen.queryByText('Your check-in is saved.', { includeHiddenElements: true }),
    ).toBeNull()

    await press('OK')
    expect(screen.getAllByText('Squat').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Back to Today' })).toBeNull()
  })

  it('waits for that load, and does not open the event as it was', async () => {
    await finishOffline()
    planned('Run', 'Squat')
    answers = [no()]
    const load = phone.answers.get('/events/Run')!
    let release: (() => void) | undefined
    phone.answers.set('/events/Run', (query) => {
      if (answers.length === 0) release ??= phone.holdApi()
      return load(query)
    })
    await comeOnline()
    await press('OK')
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.queryByText('Squat')).toBeNull()

    release?.()
    await settle()
    expect(screen.getAllByText('Squat').length).toBeGreaterThan(0)
  })

  it('stays when only an earlier one of the event was refused', async () => {
    let answerFirst!: (answer: FetchResponse) => void
    phone.onSave = () => new Promise((resolve) => (answerFirst = resolve))
    await press('Check in, Run')
    await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
    await press('Save')
    await wait(2 * SECOND)
    await press('Back to Today')
    await act(async () => router.navigate('/session/Run'))
    await settle()
    await userEvent.press(screen.getByRole('radio', { name: "Didn't" }))
    await press('Save')
    await wait(2 * SECOND)

    phone.onSave = () => NEVER
    await act(async () => answerFirst(no()))
    await settle()
    await press('OK')
    expect(screen.getByText(/Saved on this phone/)).toBeOnTheScreen()
  })

  it('stays when the check-in of another event was refused', async () => {
    await finishOffline()
    const { queue } = mockApp.openData()
    await act(() => queue.enqueue('Swim', { kind: 'day', answer: 'did' }))
    const answer = phone.onSave!
    phone.onSave = (path, token, body) =>
      path.includes('/Swim/') ? no() : answer(path, token, body)
    await comeOnline()
    await press('OK')
    expect(screen.getByText('Your check-in is saved.')).toBeOnTheScreen()
  })

  it('makes room for the word that the event is gone', async () => {
    await finishOffline()
    serve('/events/Run', () => ({}))
    phone.answers.set('/events/Run', () =>
      reply(404, { error: { code: 'not_found', message: 'No' } }),
    )
    answers = [reply(404, { error: { code: 'not_found', message: 'No' } })]
    await comeOnline()
    await press('OK')
    expect(screen.getByRole('button', { name: 'Go back' })).toBeOnTheScreen()
  })
})

describe('a refusal over the screen', () => {
  it('takes a double tap on OK for one, so the second refusal is seen', async () => {
    await leaveBothWaiting()
    answers = [no(), no()]
    await comeOnline()
    await userEvent.press(screen.getByRole('button', { name: 'OK' }))
    await userEvent.press(screen.getByRole('button', { name: 'OK' }))
    await settle()
    expect(screen.getByText('Swim')).toBeOnTheScreen()
    expect(mockApp.openData().queue.list().refused).toHaveLength(1)

    await press('OK')
    expect(has(REFUSED)).toBe(false)
  })

  it("is not closed by the second tap on Save, nor by Android's back just then", async () => {
    const back = listenForBack()
    answers = [no()]
    await press('Check in, Run')
    await userEvent.press(screen.getByRole('radio', { name: 'Did it' }))
    await userEvent.press(screen.getByRole('button', { name: 'Save' }))
    await wait(50)
    await userEvent.press(screen.getByRole('button', { name: 'OK' }))
    await back()
    expect(has(REFUSED)).toBe(true)

    await back()
    expect(has(REFUSED)).toBe(false)
  })

  it("hides what is under it, and closes with Android's back, whatever is open there", async () => {
    await leaveBothWaiting()
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
    const focus = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent').mockClear()
    const back = listenForBack()
    await act(async () => router.navigate('/session/Swim'))
    await settle()
    await userEvent.press(screen.getByRole('radio', { name: "Didn't" }))
    answers = [no(), no()]
    letSwimHang()
    await comeOnline()
    expect(has(REFUSED)).toBe(true)
    expect(focus).toHaveBeenCalledWith(expect.anything(), 'focus')
    expect(screen.queryByRole('radio')).toBeNull()

    // The form is drawn again under it, as at each minute.
    await wait(61 * SECOND)
    await back()
    expect(has(REFUSED)).toBe(false)
    expect(alert).not.toHaveBeenCalled()
    expect(screen.getByRole('radio', { name: "Didn't" })).toBeChecked()
  })

  it('names the exercises from the plan as loaded, also when the week is newer', async () => {
    planned('Run', 'Squat')
    await act(async () => router.navigate('/session/Run'))
    await settle()
    await press('Back')
    await wait(61 * SECOND)
    await comeBack()
    planned('Run', 'Lunge')
    answers = [no()]
    const results = [{ itemId: 'squat', status: 'done' }] as const
    await act(() =>
      mockApp.openData().queue.enqueue('Run', { kind: 'session', routeId: 'full', results }),
    )
    await settle()
    expect(has(REFUSED)).toBe(true)
    expect(screen.getByText('Squat')).toBeOnTheScreen()
  })
})

describe('while the request for another one hangs', () => {
  it('shows the event of a refused one as loaded again', async () => {
    await leaveBothWaiting()
    letSwimHang()
    answers = [no()]
    await comeOnline()
    await press('OK')
    expect(step('Run').queryByText(TOLD)).toBeNull()
    expect(count('Run', '0 of 3')).toBe(true)
    expect(step('Swim').getByText(TOLD)).toBeOnTheScreen()
  })

  it('has the sent one done, also after a restart without a network', async () => {
    await leaveBothWaiting()
    letSwimHang()
    // Not even the reload gets through.
    phone.answers.clear()
    await comeOnline()
    expect([...held.keys()]).toEqual(['Run'])
    expect(step('Run').queryByText(TOLD)).toBeNull()

    await screen.unmount()
    network = false
    onlineManager.setOnline(false)
    await openApp()
    expect(count('Run', '1 of 3')).toBe(true)
    expect(step('Run').queryByText(TOLD)).toBeNull()
    expect(step('Swim').getByText(TOLD)).toBeOnTheScreen()
  })
})

it('says once that a check-in of the event waits, however many screens show it', async () => {
  planned('Run', 'Squat')
  takesNone = true
  const results = [{ itemId: 'squat', status: 'done' }] as const
  await act(() =>
    mockApp.openData().queue.enqueue('Run', { kind: 'session', routeId: 'full', results }),
  )
  await settle()
  const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear()
  await act(async () => router.navigate('/session/Run'))
  await settle()
  await press('All sets done')
  await press('Finish and check in')
  expect(screen.getByText(TOLD)).toBeOnTheScreen()
  expect(said.mock.calls.filter(([text]) => text === TOLD)).toHaveLength(1)
})
