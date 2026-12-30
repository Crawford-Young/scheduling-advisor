import { screen, userEvent } from '@testing-library/react-native'
import type { ErrorCode, SaveCheckInRequest } from '@/api/contract'
import { CheckInRefused } from './CheckInRefused'
import { PLANK, renderScreen, SQUAT, STEPS, TAP, WALK } from './testing'

const onClose = jest.fn()

const SESSION: SaveCheckInRequest = {
  kind: 'session',
  routeId: 'full',
  checkedInAt: TAP,
  results: [
    {
      itemId: 'squat',
      status: 'done',
      actual: { kind: 'sets', reps: [8, 7], weight: '10 kg' },
      note: 'Felt strong',
    },
    { itemId: 'plank', status: 'partial', actual: { kind: 'hold', holdSec: [20, 15] } },
    { itemId: 'walk', status: 'done', actual: { kind: 'duration', minutes: 4.5 } },
    { itemId: 'steps', status: 'done', actual: { kind: 'intervals', rounds: 1 } },
    { itemId: 'gone', status: 'done', actual: { kind: 'circuit', rounds: 2 } },
    { itemId: 'gone-too', status: 'skipped' },
  ],
}
const DAY: SaveCheckInRequest = {
  kind: 'day',
  answer: 'did',
  note: 'Two chapters',
  checkedInAt: TAP,
}

async function show(code: ErrorCode | undefined, request = DAY): Promise<void> {
  await renderScreen(
    <CheckInRefused
      title="Strength in the park"
      code={code}
      request={request}
      items={[SQUAT, PLANK, WALK, STEPS]}
      onClose={onClose}
    />,
  )
}

describe('CheckInRefused', () => {
  it.each([
    ['clock_ahead', /clock is ahead/],
    ['not_found', /no longer in your calendar/],
    ['no_start_time', /no longer has a time/],
    ['plan_mismatch', /plan changed/],
    ['session_check_in_exists', /already has a check-in/],
    ['invalid_request', /problem in the app/],
    [undefined, /problem in the app/],
  ] as const)('says why for %s, and never that it was saved', async (code, why) => {
    await show(code)

    expect(screen.getByRole('header', { name: 'Check-in not accepted' })).toBeOnTheScreen()
    expect(screen.getByText('Strength in the park')).toBeOnTheScreen()
    expect(screen.getByText(why)).toBeOnTheScreen()
    expect(screen.queryByText(/saved|sent/i)).toBeNull()
  })

  it('shows what was entered for each exercise, even one the plan no longer has', async () => {
    await show('plan_mismatch', SESSION)

    for (const line of [
      'Squat',
      'Done: 8, 7 reps, 10 kg',
      'Felt strong',
      'Side plank',
      'Partly: 20, 15 seconds',
      'Done: 4.5 minutes',
      'Done: 1 round',
      'Exercise 5',
      'Done: 2 rounds',
      'Exercise 6',
      'Skipped',
    ]) {
      expect(screen.getByText(line)).toBeOnTheScreen()
    }
  })

  it('shows the answer and note of an event without a plan', async () => {
    await show('no_start_time')
    expect(screen.getByText('Did it')).toBeOnTheScreen()
    expect(screen.getByText('Two chapters')).toBeOnTheScreen()

    await show('no_start_time', { kind: 'day', answer: 'didnt', checkedInAt: TAP })
    expect(screen.getByText("Didn't")).toBeOnTheScreen()
  })

  it('closes with OK, but not with the second half of the tap it came up under', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000)
    await show('not_found')
    now.mockReturnValue(1_399)
    await userEvent.press(screen.getByRole('button', { name: 'OK' }))
    expect(onClose).not.toHaveBeenCalled()

    now.mockReturnValue(1_400)
    await userEvent.press(screen.getByRole('button', { name: 'OK' }))

    expect(onClose).toHaveBeenCalledTimes(1)
    now.mockRestore()
  })
})
