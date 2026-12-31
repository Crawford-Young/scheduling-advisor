import { act, render, screen, waitFor } from '@testing-library/react-native'
import { useLayoutEffect, type ReactElement } from 'react'
import { AppState, Text, type AppStateStatus } from 'react-native'

import { createMemoryStore } from '@/storage/key-value'
import { DataProvider } from '@/data/DataProvider'
import type { SignedInData } from '@/data/signed-in'
import { SignedInContext } from '@/data/signed-in-context'
import type { CybondSource } from '@/data/source'
import { PROFILE } from '@/data/testing'
import { makeEvent } from '@/features/calendar/testing'
import { addDays, todayIn, weekStartOf } from '@/pure/days'
import type { Profile, ScheduleEvent } from '@/pure/types'

import { createReminderHome, type ReminderKeeper } from './reminder-keeper'
import { ReminderSync } from './ReminderSync'
import { createFakeNotifications, type FakeNotifications } from './testing'
import { useReminders, type Reminders } from './useReminders'

const mockDemo: { keeper: ReminderKeeper | null } = { keeper: null }
jest.mock('./demo-reminders', () => ({ demoReminders: { current: () => mockDemo.keeper } }))

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const soon = (): string => new Date(Date.now() + 36e5).toISOString()
const nextWeekDay = (): string => addDays(weekStartOf(todayIn(Date.now(), zone)), 9)
const dated = (id: string, startAt: string, over: Partial<ScheduleEvent> = {}): ScheduleEvent => ({
  ...makeEvent(id, startAt, null, { remindMinutesBefore: 0, ...over }),
  localDate: todayIn(Date.parse(startAt), zone),
})

interface Phone {
  readonly phone: FakeNotifications
  readonly keeper: ReminderKeeper
  readonly asked: string[]
  events: readonly ScheduleEvent[]
  profile: Profile | null
  readonly source: CybondSource
}

function createPhone(): Phone {
  const phone = createFakeNotifications()
  const home = createReminderHome({ mode: 'demo', phone, store: createMemoryStore() })
  const asked: string[] = []
  const made: Phone = {
    phone,
    keeper: home.open(() => true)!,
    asked,
    events: [dated('a', soon()), dated('b', `${nextWeekDay()}T12:00:00.000Z`)],
    profile: { ...PROFILE, remindersEnabled: false },
    source: {
      getSchedule: async ({
        from,
        to,
        timeZone,
      }: {
        from: string
        to: string
        timeZone: string
      }) => {
        asked.push(from)
        const events = made.events.filter(({ localDate }) => localDate >= from && localDate <= to)
        return { ok: true, data: { timeZone, from, to, events, truncated: false } }
      },
      getProfile: async () =>
        made.profile === null
          ? { ok: false, error: { kind: 'unauthorized' } }
          : { ok: true, data: made.profile },
    } as unknown as CybondSource,
  }
  mockDemo.keeper = made.keeper
  return made
}

let shown: Reminders
function Me(): ReactElement {
  const reminders = useReminders()
  useLayoutEffect(() => {
    shown = reminders
  })
  return <Text>{reminders.available ? 'row' : 'no row'}</Text>
}

const app = (source: CybondSource, mode: 'live' | 'demo' = 'demo'): ReactElement => (
  <DataProvider mode={mode} makeSource={() => source} store={createMemoryStore()}>
    <ReminderSync />
    <Me />
  </DataProvider>
)

/** The app comes back to the front. */
let front: () => void

beforeEach(() => {
  const listeners = new Set<(state: AppStateStatus) => void>()
  jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
    if (type === 'change') listeners.add(listener)
    return { remove: () => listeners.delete(listener) }
  })
  front = () => {
    for (const listener of listeners) listener('background')
    for (const listener of listeners) listener('active')
  }
})
afterEach(() => jest.restoreAllMocks())

const names = ({ phone }: Phone): string[] => [...phone.scheduled.keys()].sort()

it('loads nothing while off, and this week and the next once on', async () => {
  const made = createPhone()
  await render(app(made.source))
  await screen.findByText('row')
  expect(shown).toMatchObject({ on: false, allowed: 'ask' })
  expect(made.asked).toEqual([])

  await act(() => shown.turnOn())
  expect(shown).toMatchObject({ on: true, allowed: 'yes' })
  await waitFor(() => expect(names(made)).toEqual(['demo.a', 'demo.b']))
  expect(made.asked).toContain(weekStartOf(nextWeekDay()))

  await act(() => shown.turnOff())
  expect(shown.on).toBe(false)
  expect(names(made)).toEqual([])
})

it('loads nothing while the phone does not allow it, and looks again when the app comes back', async () => {
  const made = createPhone()
  made.phone.answer = 'no'
  await render(app(made.source))
  await screen.findByText('row')
  await act(() => shown.turnOn())
  expect(shown).toMatchObject({ on: true, allowed: 'no' })
  expect(made.asked).toEqual([])

  made.phone.permission = 'yes'
  await act(async () => front())
  await waitFor(() => expect(names(made)).toEqual(['demo.a', 'demo.b']))
  expect(shown.allowed).toBe('yes')
})

it('follows the clock of the profile', async () => {
  const made = createPhone()
  made.events = [dated('a', soon(), { remindMinutesBefore: 5 })]
  await render(app(made.source))
  await act(() => shown.turnOn())
  await waitFor(() =>
    expect(made.phone.scheduled.get('demo.a')?.body).toMatch(/^Starts at \d+:\d\d$/),
  )
})

it('goes on by the clock of the phone when the profile did not load', async () => {
  const made = createPhone()
  made.profile = null
  made.events = [dated('a', soon(), { remindMinutesBefore: 5 })]
  await render(app(made.source))
  await act(() => made.keeper.turnOn())
  await waitFor(() => expect(made.phone.scheduled.get('demo.a')?.body).toMatch(/^Starts at /))
})

it.each<[string, Profile | null]>([
  ['the server has no reminders yet', PROFILE],
  ['the profile did not load', null],
])('is not offered when %s', async (_what, profile) => {
  const made = createPhone()
  made.profile = profile
  await render(app(made.source))
  await act(async () => undefined)
  expect(shown.available).toBe(false)
})

it('is not offered on a device without notifications', async () => {
  const made = createPhone()
  mockDemo.keeper = null
  await render(app(made.source))
  await act(async () => undefined)
  expect(shown).toMatchObject({ available: false, on: false, allowed: null })
  await shown.turnOn()
  await shown.turnOff()
  expect(shown.on).toBe(false)
})

it('takes those of the sign-in for a person, never those of the demo', async () => {
  const demo = createPhone()
  const live = createPhone()
  mockDemo.keeper = demo.keeper
  const data = { reminders: live.keeper } as unknown as SignedInData
  await render(<SignedInContext value={data}>{app(live.source, 'live')}</SignedInContext>)
  await screen.findByText('row')
  await act(() => shown.turnOn())
  expect(live.keeper.getState().on).toBe(true)
  expect(demo.keeper.getState().on).toBe(false)
})

it('has none for a person without a sign-in around it', async () => {
  const made = createPhone()
  await render(app(made.source, 'live'))
  await act(async () => undefined)
  expect(shown.available).toBe(false)
})
