import { useState, type ReactElement } from 'react'
import { act, fireEvent, screen, userEvent, within } from '@testing-library/react-native'
import * as ReactNative from 'react-native'
import { AccessibilityInfo, Alert, BackHandler, ScrollView } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'
import type { PlanItem, SessionCheckIn as StoredCheckIn } from '@/pure/types'
import { SessionCheckIn, type SessionCheckInProps } from './SessionCheckIn'
import { PLANK, renderScreen, SQUAT, STEPS, TAP, TAP_MS, WALK } from './testing'

// Its native half is missing in Jest.
jest.mock('react-native-reanimated', () => ({ useReducedMotion: jest.fn() }))

const LEAVE_TITLE = 'Leave without saving?'

const user = userEvent.setup()
const onSave = jest.fn<Promise<void>, Parameters<SessionCheckInProps['onSave']>>()
const onBack = jest.fn()
let announce: jest.SpyInstance
let alert: jest.SpyInstance<void, Parameters<typeof Alert.alert>>

async function show(props: Partial<SessionCheckInProps> = {}): Promise<void> {
  await renderScreen(
    <SessionCheckIn
      items={[SQUAT, WALK]}
      routeId="full"
      saved={null}
      doneItemIds={[]}
      nowMs={() => TAP_MS}
      onSave={onSave}
      onBack={onBack}
      {...props}
    />,
  )
}

function choice(name: string, exercise?: string) {
  return screen.getByRole('radio', {
    name: exercise === undefined ? name : `${name}, ${exercise}`,
  })
}

async function choose(name: string, exercise?: string): Promise<void> {
  await user.press(choice(name, exercise))
}

async function type(label: string, text: string): Promise<void> {
  await fireEvent.changeText(screen.getByLabelText(label), text)
}

async function save(): Promise<void> {
  await user.press(screen.getByRole('button', { name: 'Save' }))
}

function stored(results: StoredCheckIn['results'], routeId = 'full'): StoredCheckIn {
  return { kind: 'session', answer: 'did', routeId, results, checkedInAt: TAP }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(useReducedMotion).mockReturnValue(false)
  onSave.mockResolvedValue(undefined)
  announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {})
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('How did it go?', () => {
  it('starts with no answer when nothing was ticked, and asks for one', async () => {
    await show()
    for (const name of ['Done', 'Partly', 'Skipped']) expect(choice(name)).not.toBeChecked()

    await save()

    expect(screen.getByText('Choose Done, Partly or Skipped.')).toBeOnTheScreen()
    expect(announce).toHaveBeenCalledWith('Choose Done, Partly or Skipped.')
    expect(onSave).not.toHaveBeenCalled()

    await choose('Done')
    expect(screen.queryByText('Choose Done, Partly or Skipped.')).toBeNull()
  })

  it('sends every exercise as done with the planned numbers, at the moment of the tap', async () => {
    await show()
    await choose('Done')
    expect(choice('Done')).toBeChecked()

    await save()

    expect(onSave).toHaveBeenCalledWith({
      kind: 'session',
      routeId: 'full',
      results: [
        {
          itemId: 'squat',
          status: 'done',
          actual: { kind: 'sets', reps: [8, 8], weight: '10 kg' },
        },
        { itemId: 'walk', status: 'done', actual: { kind: 'duration', minutes: 5 } },
      ],
      checkedInAt: TAP,
    })
  })

  it('sends every exercise as skipped, with no numbers to fill in but room for a note', async () => {
    await show({ doneItemIds: ['squat'] })
    await choose('Skipped')
    expect(screen.queryByLabelText('Squat, set 1, reps')).toBeNull()

    await user.press(screen.getByRole('button', { name: 'Add note, Squat' }))
    await type('Note, Squat', 'Sore knee')
    await save()

    expect(onSave.mock.calls[0]?.[0].results).toEqual([
      { itemId: 'squat', status: 'skipped', note: 'Sore knee' },
      { itemId: 'walk', status: 'skipped' },
    ])
  })

  it('is Done from the start when every exercise was ticked', async () => {
    await show({ doneItemIds: ['walk', 'squat'] })

    expect(choice('Done')).toBeChecked()
  })

  it('shows a choice for each exercise with Partly, starting from the ticks', async () => {
    await show({ doneItemIds: ['squat'] })
    expect(choice('Partly')).toBeChecked()
    expect(choice('Done', 'Squat')).toBeChecked()
    for (const name of ['Done', 'Partly', 'Skipped']) {
      expect(choice(name, 'Brisk walk')).not.toBeChecked()
    }

    await choose('Skipped', 'Brisk walk')
    expect(screen.queryByLabelText('Brisk walk, minutes')).toBeNull()
    await choose('Partly', 'Squat')
    await type('Squat, set 2, reps', '4')
    await save()

    expect(onSave.mock.calls[0]?.[0].results).toEqual([
      {
        itemId: 'squat',
        status: 'partial',
        actual: { kind: 'sets', reps: [8, 4], weight: '10 kg' },
      },
      { itemId: 'walk', status: 'skipped' },
    ])
  })

  it('brings the choices back when Partly is chosen again', async () => {
    await show({ doneItemIds: ['squat'] })
    await choose('Skipped', 'Brisk walk')
    await choose('Done')
    expect(screen.queryByRole('radio', { name: 'Done, Squat' })).toBeNull()

    await choose('Partly')

    expect(choice('Done', 'Squat')).toBeChecked()
    expect(choice('Skipped', 'Brisk walk')).toBeChecked()
  })
})

describe('a check-in saved before', () => {
  it('starts from its numbers, notes and choices', async () => {
    await show({
      saved: stored([
        {
          itemId: 'squat',
          status: 'partial',
          actual: { kind: 'sets', reps: [6, 5], weight: '12 kg' },
          note: 'Slow',
        },
        { itemId: 'walk', status: 'skipped' },
      ]),
    })

    expect(choice('Partly')).toBeChecked()
    expect(choice('Partly', 'Squat')).toBeChecked()
    expect(choice('Skipped', 'Brisk walk')).toBeChecked()
    expect(screen.getByLabelText('Squat, set 1, reps')).toHaveDisplayValue('6')
    expect(screen.getByLabelText('Weight, Squat')).toHaveDisplayValue('12 kg')
    expect(screen.getByLabelText('Note, Squat')).toHaveDisplayValue('Slow')
  })

  it('is Skipped when all of it was', async () => {
    await show({
      saved: stored([
        { itemId: 'squat', status: 'skipped' },
        { itemId: 'walk', status: 'skipped' },
      ]),
    })

    expect(choice('Skipped')).toBeChecked()
  })

  it('gives way to what was ticked this time', async () => {
    await show({
      saved: stored([
        { itemId: 'squat', status: 'skipped' },
        { itemId: 'walk', status: 'done', actual: { kind: 'duration', minutes: 4 } },
      ]),
      doneItemIds: ['squat'],
    })

    expect(choice('Done')).toBeChecked()
    expect(screen.getByLabelText('Brisk walk, minutes')).toHaveDisplayValue('4')
  })

  it('counts for nothing when it was for another route', async () => {
    await show({
      saved: stored([{ itemId: 'squat', status: 'done', note: 'Easy' }], 'short'),
    })

    for (const name of ['Done', 'Partly', 'Skipped']) expect(choice(name)).not.toBeChecked()
    expect(screen.queryByLabelText('Note, Squat')).toBeNull()
  })
})

describe('What you did', () => {
  it('names each box by exercise, set, side and measure', async () => {
    await show({ items: [SQUAT, PLANK, WALK, STEPS] })

    for (const label of [
      'Squat, set 2, reps',
      'Side plank, hold 1 left, seconds',
      'Side plank, hold 2 right, seconds',
      'Brisk walk, minutes',
      'Step ups, rounds out of 6',
    ]) {
      expect(screen.getByLabelText(label)).toBeOnTheScreen()
    }
    expect(screen.getByText('Left', { includeHiddenElements: true })).toBeOnTheScreen()
    expect(screen.getByText('Right', { includeHiddenElements: true })).toBeOnTheScreen()
  })

  it('keeps the two sides apart in what it sends', async () => {
    await show({ items: [PLANK], doneItemIds: ['plank'] })
    await type('Side plank, hold 1 right, seconds', '15')
    await type('Side plank, hold 2 left, seconds', '10')

    await save()

    expect(onSave.mock.calls[0]?.[0].results[0]?.actual).toEqual({
      kind: 'hold',
      holdSec: [20, 15, 10, 20],
    })
  })

  it('takes a decimal comma, which some keyboards have instead of the point', async () => {
    await show({ items: [WALK], doneItemIds: ['walk'] })
    await type('Brisk walk, minutes', '4,5')

    await save()

    expect(onSave.mock.calls[0]?.[0].results[0]?.actual).toEqual({ kind: 'duration', minutes: 4.5 })
  })

  it('opens the note and the weight on request, within their limits', async () => {
    await show({ items: [PLANK], doneItemIds: ['plank'] })
    expect(screen.queryByLabelText('Note, Side plank')).toBeNull()

    await user.press(screen.getByRole('button', { name: 'Add weight, Side plank' }))
    await user.press(screen.getByRole('button', { name: 'Add note, Side plank' }))
    expect(screen.queryByRole('button', { name: 'Add note, Side plank' })).toBeNull()
    expect(screen.getByLabelText('Weight, Side plank').props.maxLength).toBe(50)
    expect(screen.getByLabelText('Note, Side plank').props.maxLength).toBe(500)
    await type('Weight, Side plank', ' 5 kg ')
    await type('Note, Side plank', 'Held longer')
    await save()

    expect(onSave.mock.calls[0]?.[0].results[0]).toMatchObject({
      actual: { weight: '5 kg' },
      note: 'Held longer',
    })
  })

  it('offers no weight where the exercise has none', async () => {
    await show({ items: [WALK] })

    expect(screen.queryByRole('button', { name: /^Add weight/ })).toBeNull()
  })
})

describe('a problem', () => {
  const NO_NUMBER = 'Enter a number of 0 or more in each field for Squat.'
  const TOO_LARGE = 'Some numbers are too large to save.'

  it('is shown beside each exercise it is about, the first one read out and scrolled to', async () => {
    const scrollTo = jest.spyOn(ScrollView.prototype, 'scrollTo').mockImplementation(() => {})
    await show({ doneItemIds: ['squat', 'walk'] })
    await fireEvent(screen.getByTestId('exercise-squat'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 240, width: 358, height: 120 } },
    })
    await type('Squat, set 1, reps', '')
    await type('Brisk walk, minutes', '9000')

    await save()

    expect(within(screen.getByTestId('exercise-squat')).getByText(NO_NUMBER)).toBeOnTheScreen()
    expect(within(screen.getByTestId('exercise-walk')).getByText(TOO_LARGE)).toBeOnTheScreen()
    expect(announce).toHaveBeenCalledTimes(1)
    expect(announce).toHaveBeenCalledWith(NO_NUMBER)
    expect(scrollTo).toHaveBeenCalledWith({ y: 240, animated: true })
    expect(onSave).not.toHaveBeenCalled()

    await type('Squat, set 1, reps', '7')
    expect(screen.queryByText(NO_NUMBER)).toBeNull()
    expect(screen.getByText(TOO_LARGE)).toBeOnTheScreen()
  })

  it('is brought into view without moving for reduced motion', async () => {
    jest.mocked(useReducedMotion).mockReturnValue(true)
    const scrollTo = jest.spyOn(ScrollView.prototype, 'scrollTo').mockImplementation(() => {})
    await show()
    await save()
    expect(scrollTo).toHaveBeenCalledWith({ y: 0, animated: false })
  })

  it('is an exercise without a choice after Partly', async () => {
    await show()
    await choose('Partly')
    await choose('Done', 'Squat')

    await save()

    expect(
      within(screen.getByTestId('exercise-walk')).getByText(
        'Choose Done, Partly or Skipped for Brisk walk.',
      ),
    ).toBeOnTheScreen()
  })

  it('is a route without exercises', async () => {
    await show({ items: [] })

    await save()

    expect(screen.getByText('Nothing to check in')).toBeOnTheScreen()
    expect(onSave).not.toHaveBeenCalled()
  })
})

describe('Save', () => {
  it('saves a double tap once, with the moment of the first tap', async () => {
    let resolve = (): void => {}
    onSave.mockReturnValue(new Promise<void>((done) => (resolve = done)))
    const nowMs = jest
      .fn()
      .mockReturnValueOnce(TAP_MS)
      .mockReturnValue(TAP_MS + 200)
    await show({ doneItemIds: ['squat', 'walk'], nowMs })
    const { onClick: tap } = screen.getByRole('button', { name: 'Save' }).props as {
      readonly onClick: () => void
    }

    // Both before the screen has drawn the first tap's answer.
    await act(() => {
      tap()
      tap()
    })
    expect(screen.getByRole('button', { name: 'Saving' })).toBeDisabled()
    await act(() => resolve())
    await user.press(screen.getByRole('button', { name: 'Saving' }))

    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]?.[0].checkedInAt).toBe(TAP)
  })

  it('keeps what was entered when it fails, says so, and takes a new tap', async () => {
    const FAILED = "This phone couldn't save it. What you entered is still here. Try again."
    onSave.mockRejectedValueOnce(new Error('disk full'))
    const nowMs = jest
      .fn()
      .mockReturnValueOnce(TAP_MS)
      .mockReturnValue(TAP_MS + 1)
    await show({ doneItemIds: ['squat', 'walk'], nowMs })
    await type('Squat, set 1, reps', '7')

    await save()

    expect(screen.getByText(FAILED)).toBeOnTheScreen()
    expect(announce).toHaveBeenCalledWith(FAILED)
    expect(screen.getByLabelText('Squat, set 1, reps')).toHaveDisplayValue('7')

    await save()

    expect(screen.queryByText(FAILED)).toBeNull()
    expect(onSave).toHaveBeenCalledTimes(2)
    expect(onSave.mock.calls[1]?.[0].checkedInAt).toBe('2027-01-05T18:30:00.008Z')
  })
})

describe('Back', () => {
  async function back(): Promise<void> {
    await user.press(screen.getByRole('button', { name: 'Back' }))
  }

  it('leaves at once when nothing was entered', async () => {
    await show({ doneItemIds: ['squat'] })

    await back()

    expect(onBack).toHaveBeenCalledTimes(1)
    expect(alert).not.toHaveBeenCalled()
  })

  it('asks first when something was, and leaves only on "Leave"', async () => {
    await show({ doneItemIds: ['squat'] })
    await type('Squat, set 1, reps', '7')

    await back()

    expect(onBack).not.toHaveBeenCalled()
    const [title, , buttons] = alert.mock.calls[0]!
    expect(title).toBe(LEAVE_TITLE)
    expect(buttons?.map((button) => button.text)).toEqual(['Keep editing', 'Leave'])
    buttons?.[0]?.onPress?.()
    expect(onBack).not.toHaveBeenCalled()
    buttons?.[1]?.onPress?.()
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('asks after a change of answer too, and not when it is changed back', async () => {
    await show({ doneItemIds: ['squat', 'walk'] })
    await choose('Skipped')
    await back()
    expect(alert).toHaveBeenCalledTimes(1)

    await choose('Done')
    await back()

    expect(onBack).toHaveBeenCalledTimes(1)
  })

  describe('while a save is on its way', () => {
    const press = (at: number): void => {
      alert.mock.calls.at(-1)?.[2]?.[at]?.onPress?.()
    }
    let fail: (reason: Error) => void

    beforeEach(async () => {
      onSave.mockReturnValue(new Promise((_, reject) => (fail = reject)))
      await show({ doneItemIds: ['squat', 'walk'] })
      await type('Squat, set 1, reps', '7')
      await save()
      await back()
    })

    it('says that it is, and not that the entries will be lost', () => {
      const [title, text, buttons] = alert.mock.calls[0]!
      expect(title).toBe('Still saving')
      expect(text).not.toMatch(/lost/)
      expect(buttons?.map((button) => button.text)).toEqual(['Wait', 'Leave'])
      expect(onBack).not.toHaveBeenCalled()
      press(1)
      expect(onBack).toHaveBeenCalledTimes(1)
    })

    it('asks about the entries after all when the save failed under the question', async () => {
      await act(async () => fail(new Error('disk full')))
      press(1)
      expect(onBack).not.toHaveBeenCalled()
      expect(alert.mock.calls.at(-1)?.[0]).toBe(LEAVE_TITLE)
    })

    it('only tells of a failure once the form is gone', async () => {
      await screen.unmount()
      announce.mockClear()
      await act(async () => fail(new Error('disk full')))
      expect(alert.mock.calls.at(-1)?.[0]).toBe('Check-in not saved')
      expect(onBack).not.toHaveBeenCalled()
      expect(announce).not.toHaveBeenCalled()
    })
  })

  it('does the same for the back button of an Android phone', async () => {
    jest.replaceProperty(ReactNative.Platform, 'OS', 'android')
    const remove = jest.fn()
    let press: Parameters<typeof BackHandler.addEventListener>[1] = () => false
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_, handler) => {
      press = handler
      return { remove }
    })
    await show()
    await choose('Done')

    expect(press({} as Parameters<typeof press>[0])).toBe(true)

    expect(alert.mock.calls[0]?.[0]).toBe(LEAVE_TITLE)
    expect(onBack).not.toHaveBeenCalled()
    await screen.unmount()
    expect(remove).toHaveBeenCalled()
  })
})

describe('large text', () => {
  it('stacks the answers and widens the boxes', async () => {
    jest
      .spyOn(ReactNative, 'useWindowDimensions')
      .mockReturnValue({ width: 390, height: 844, scale: 2, fontScale: 2 })
    await show()

    expect(screen.getByLabelText('How did it go?')).toHaveStyle({
      flexDirection: 'column',
    })
    expect(screen.getByLabelText('Squat, set 1, reps')).toHaveStyle({ width: 104 })
  })
})

describe('a plan that changes while the form is open', () => {
  it.each([
    ['a step added', [PLANK, SQUAT, WALK]],
    ['two swapped', [WALK, SQUAT]],
    ['one taken out', [WALK]],
  ])('keeps and sends the steps it opened with: %s', async (_, later) => {
    let reload: (items: readonly PlanItem[]) => void = () => undefined
    function Reloading(): ReactElement {
      const [items, setItems] = useState<readonly PlanItem[]>([SQUAT, WALK])
      reload = setItems
      return (
        <SessionCheckIn
          items={items}
          routeId="full"
          saved={null}
          doneItemIds={[]}
          nowMs={() => TAP_MS}
          onSave={onSave}
          onBack={onBack}
        />
      )
    }
    await renderScreen(<Reloading />)
    await choose('Partly')
    await choose('Done', SQUAT.name)
    await choose('Skipped', WALK.name)
    await type('Squat, set 1, reps', '7')

    await act(async () => reload(later))

    expect(screen.getByLabelText('Squat, set 1, reps')).toHaveDisplayValue('7')
    await save()
    const request = onSave.mock.calls[0]![0]
    expect(request).toMatchObject({
      results: [
        { itemId: SQUAT.id, status: 'done' },
        { itemId: WALK.id, status: 'skipped' },
      ],
    })
  })
})
