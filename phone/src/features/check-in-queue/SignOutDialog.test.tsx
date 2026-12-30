import { act, render, screen, userEvent } from '@testing-library/react-native'
import { BackHandler } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'

import type { SaveCheckInRequest } from '@/api/contract'
import { useSession } from '@/data/session-store'
import type { SignOutQuestion } from '@/data/sign-out'

import type { CheckInList, CheckInQueue } from './check-in-queue'
import { SignOutDialog } from './SignOutDialog'

jest.mock('@/auth/phone-auth', () => ({ getPhoneAuth: jest.fn() }))

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
}
const AT = '2027-01-05T18:00:00.000Z'
const DAY: SaveCheckInRequest = { kind: 'day', answer: 'did', checkedInAt: AT }
const SESSION: SaveCheckInRequest = {
  kind: 'session',
  routeId: 'home',
  results: [],
  checkedInAt: AT,
}
const WAITS: Partial<CheckInList> = { waiting: [{ eventId: 'run', checkIn: DAY }] }
const answer = jest.fn()

async function renderDialog(
  status: SignOutQuestion['status'],
  left: Partial<CheckInList> = {},
): Promise<void> {
  const list = { loaded: true, waiting: [], refused: [], unreadable: [], ...left }
  const queue = { list: () => list, subscribe: () => () => undefined } as unknown as CheckInQueue
  useSession.setState({ signOutQuestion: { status, answer } })
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <SignOutDialog queue={queue} />
    </SafeAreaProvider>,
  )
}

/** Longer than a double tap takes. */
const LOOKED_MS = 1_000
const look = () => act(() => jest.advanceTimersByTime(LOOKED_MS))

beforeEach(() => {
  jest.useFakeTimers()
  answer.mockClear()
})
afterEach(async () => {
  await act(() => useSession.setState({ signOutQuestion: null }))
  jest.useRealTimers()
})

it('deletes nothing under the second half of a tap on the screen below', async () => {
  await renderDialog('asked', WAITS)
  const remove = screen.getByRole('button', { name: 'Sign out and delete them' })
  await userEvent.press(remove)
  expect(answer).not.toHaveBeenCalled()
  await look()
  await userEvent.press(remove)
  expect(answer).toHaveBeenCalledWith('leave')
})

it('shows nothing without a question', async () => {
  await renderDialog('asked')
  await act(() => useSession.setState({ signOutQuestion: null }))
  expect(screen.queryByRole('header')).toBeNull()
})

it('says what is left, each in its own words', async () => {
  await renderDialog('asked', {
    waiting: [
      { eventId: 'run', checkIn: DAY },
      { eventId: 'run', checkIn: DAY },
      { eventId: 'swim', checkIn: DAY },
    ],
    refused: [
      { eventId: 'gym', checkIn: SESSION },
      { eventId: 'walk', checkIn: DAY },
    ],
    unreadable: ['a', 'b', 'c'],
  })
  expect(
    screen.getByRole('header', { name: 'Some check-ins are only on this phone' }),
  ).toBeOnTheScreen()
  expect(screen.getByText('2 check-ins wait to be sent.')).toBeOnTheScreen()
  expect(screen.getByText('1 session check-in was not accepted.')).toBeOnTheScreen()
  expect(screen.getByText("Some check-ins on this phone can't be read.")).toBeOnTheScreen()
  expect(screen.getByText('If you delete them, they are gone for good.')).toBeOnTheScreen()
})

it('counts more than one refused session', async () => {
  const refused = [
    { eventId: 'gym', checkIn: SESSION },
    { eventId: 'swim', checkIn: SESSION },
  ]
  await renderDialog('asked', { refused })
  expect(screen.getByText('2 session check-ins were not accepted.')).toBeOnTheScreen()
  expect(screen.queryByText(/to be sent/)).toBeNull()
})

it('does not claim to know what it could not read', async () => {
  await renderDialog('asked', { loaded: false })
  expect(
    screen.getByRole('header', { name: 'Some check-ins may be only on this phone' }),
  ).toBeOnTheScreen()
  expect(
    screen.getByText("The list of check-ins that wait can't be read just now."),
  ).toBeOnTheScreen()
})

it.each([
  ['Try again', 'again'],
  ['Sign out and delete them', 'leave'],
  ['Stay signed in', 'stay'],
])('answers "%s"', async (name, given) => {
  await renderDialog('asked', WAITS)
  await look()
  await userEvent.press(screen.getByRole('button', { name }))
  expect(answer.mock.calls).toEqual([[given]])
})

it('offers another try only for what another try can help', async () => {
  const refused = [{ eventId: 'gym', checkIn: SESSION }]
  await renderDialog('asked', { refused, unreadable: ['a'] })
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Sign out and delete them' })).toBeOnTheScreen()
  expect(screen.getByRole('button', { name: 'Stay signed in' })).toBeOnTheScreen()

  await renderDialog('asked', { ...WAITS, refused })
  expect(screen.getByRole('button', { name: 'Try again' })).toBeOnTheScreen()

  await renderDialog('asked', { loaded: false })
  expect(screen.getByRole('button', { name: 'Try again' })).toBeOnTheScreen()
})

it("stays signed in with Android's back", async () => {
  const listen = jest.spyOn(BackHandler, 'addEventListener')
  await renderDialog('asked')
  expect(listen.mock.calls.at(-1)?.[1]({} as never)).toBe(true)
  expect(answer.mock.calls).toEqual([['stay']])
})

it('can still be answered while it tries', async () => {
  await renderDialog('trying', WAITS)
  expect(screen.getByRole('button', { name: 'Sending…' })).toBeBusy()
  expect(screen.getByRole('button', { name: 'Sign out and delete them' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Stay signed in' })).toBeEnabled()
})

it('says when they could not be deleted, and what signing out then does', async () => {
  await renderDialog('not_deleted')
  expect(
    screen.getByText('They could not be deleted. If you sign out anyway, they stay on this phone.'),
  ).toBeOnTheScreen()
  expect(screen.queryByText(/gone for good/)).toBeNull()
  await look()
  await userEvent.press(screen.getByRole('button', { name: 'Sign out anyway' }))
  expect(answer.mock.calls).toEqual([['leave']])
})
