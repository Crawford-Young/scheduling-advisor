import { fireEvent, render, screen, userEvent } from '@testing-library/react-native'
import { EventDetails } from './EventDetails'
import { at, makeEvent, TODAY } from './testing'
import type { EventDetailsProps } from './types'

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

const POTTERY = makeEvent('Pottery class', at('17:30'), at('18:30'))

async function show(over: Partial<EventDetailsProps> = {}): Promise<EventDetailsProps> {
  const props: EventDetailsProps = {
    event: POTTERY,
    today: TODAY,
    timeZone: 'UTC',
    use24h: false,
    onOpenSession: jest.fn(),
    onClose: jest.fn(),
    ...over,
  }
  await render(<EventDetails {...props} />)
  return props
}

it('shows the title, the day, the time, the place and the notes', async () => {
  await show({
    event: { ...POTTERY, location: 'Clay room', fixed: true },
    description: 'Bring an apron.',
  })

  expect(screen.getByRole('header', { name: 'Pottery class' })).toBeOnTheScreen()
  for (const text of [
    'Tuesday, January 5',
    '5:30 to 6:30 PM',
    'Clay room',
    'Bring an apron.',
    'Fixed',
  ]) {
    expect(screen.getByText(text)).toBeOnTheScreen()
  }
})

it.each([undefined, null, ''])('leaves out what it does not know (%s)', async (description) => {
  await show({ description })

  expect(screen.getByText('Can move')).toBeOnTheScreen()
  expect(screen.queryByText(/null|undefined/)).toBeNull()
  expect(screen.queryByTestId('event-place')).toBeNull()
  expect(screen.queryByTestId('event-notes')).toBeNull()
  // Neither a plan nor a habit: nothing to open or check in.
  expect(screen.getAllByRole('button')).toHaveLength(1)
})

it('has no bar at the bottom with nothing to put in it, as while it loads', async () => {
  await show()
  expect(screen.queryByTestId('event-actions')).toBeNull()
  await screen.unmount()

  await show({ onDelete: jest.fn() })
  expect(screen.getByTestId('event-actions')).toBeOnTheScreen()
})

it('opens the session of an event with a plan', async () => {
  const event = { ...POTTERY, hasPlan: true, tracked: true }
  const { onOpenSession } = await show({ event })

  await userEvent.press(screen.getByRole('button', { name: 'Open session' }))

  expect(onOpenSession).toHaveBeenCalledWith(event)
  expect(screen.queryByRole('button', { name: 'Check in' })).toBeNull()
})

it('checks in on a habit without a plan', async () => {
  const event = { ...POTTERY, tracked: true }
  const { onOpenSession } = await show({ event })

  await userEvent.press(screen.getByRole('button', { name: 'Check in' }))

  expect(onOpenSession).toHaveBeenCalledWith(event)
})

it('offers no plain answer over one with exercises whose plan is gone', async () => {
  const checkedInAt = at('18:40')
  const day = { kind: 'day', answer: 'did', note: null, checkedInAt } as const
  const session = {
    kind: 'session',
    answer: 'did',
    routeId: 'r',
    results: [],
    checkedInAt,
  } as const
  await show({ event: { ...POTTERY, tracked: true, checkIn: day } })
  expect(screen.getByRole('button', { name: 'Check in' })).toBeOnTheScreen()
  await screen.unmount()

  await show({ event: { ...POTTERY, tracked: true, checkIn: session } })
  expect(screen.queryByRole('button', { name: 'Check in' })).toBeNull()
})

it('closes, with a target that is large enough', async () => {
  const { onClose } = await show()
  const close = screen.getByRole('button', { name: 'Close' })

  expect(close).toHaveStyle({ width: 44, height: 44 })
  await userEvent.press(close)

  expect(onClose).toHaveBeenCalledTimes(1)
})

it('closes by the escape of a screen reader', async () => {
  const { onClose } = await show()
  await fireEvent(screen.getByRole('header', { name: 'Pottery class' }), 'accessibilityEscape')
  expect(onClose).toHaveBeenCalledTimes(1)
})
