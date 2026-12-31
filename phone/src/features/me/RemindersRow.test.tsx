import { render, screen, userEvent } from '@testing-library/react-native'
import * as ReactNative from 'react-native'

import { useProfile } from '@/data/useProfile'
import { useReminders, type Reminders } from '@/features/reminders/useReminders'
import { colors, rgb } from '@/theme/tokens'

import { RemindersRow } from './RemindersRow'

jest.mock('@/data/useProfile', () => ({ useProfile: jest.fn() }))
jest.mock('@/features/reminders/useReminders', () => ({ useReminders: jest.fn() }))

const NAME = 'Reminders on this phone'
const OFF = 'Get a reminder at the time set for each event.'
const COVERS = /^Covers this week and the next\./
const LEAD = 'Set how long before an event you want it in Cybond on the web.'
const TWICE = 'Reminders are also on in Cybond on the web, so one can come twice.'
const REFUSED = 'This phone does not let Cybond show notifications.'

const turnOn = jest.fn(async () => undefined)
const turnOff = jest.fn(async () => undefined)

async function show(over: Partial<Reminders>, remindersEnabled?: boolean): Promise<void> {
  jest.mocked(useReminders).mockReturnValue({
    available: true,
    on: false,
    allowed: 'yes',
    turnOn,
    turnOff,
    ...over,
  })
  jest.mocked(useProfile).mockReturnValue({
    data: remindersEnabled === undefined ? undefined : { remindersEnabled },
  } as ReturnType<typeof useProfile>)
  await render(<RemindersRow />)
}

beforeEach(() => jest.clearAllMocks())
afterEach(() => jest.restoreAllMocks())

const theSwitch = (): ReturnType<typeof screen.getByRole> =>
  screen.getByRole('switch', { name: NAME })

it('is not there where the phone or the server has no reminders', async () => {
  await show({ available: false, on: true }, true)
  expect(screen.toJSON()).toBeNull()
})

it('says what it does while it is off, and is turned on by a press', async () => {
  await show({}, true)
  expect(theSwitch()).not.toBeChecked()
  expect(screen.getByText(OFF)).toBeOnTheScreen()
  expect(screen.queryByText(COVERS)).toBeNull()
  expect(screen.queryByText(TWICE)).toBeNull()

  await userEvent.press(theSwitch())
  expect(turnOn).toHaveBeenCalledTimes(1)
  expect(turnOff).not.toHaveBeenCalled()
})

it('says what it covers while it is on, and is turned off by a press', async () => {
  await show({ on: true }, false)
  expect(theSwitch()).toBeChecked()
  expect(screen.getByText(COVERS)).toBeOnTheScreen()
  expect(screen.getByText(LEAD)).toBeOnTheScreen()
  expect(screen.queryByText(OFF)).toBeNull()
  expect(screen.queryByText(TWICE)).toBeNull()

  await userEvent.press(theSwitch())
  expect(turnOff).toHaveBeenCalledTimes(1)
  expect(turnOn).not.toHaveBeenCalled()
})

it('says that one can come twice when they are on in Cybond on the web, too', async () => {
  await show({ on: true }, true)
  expect(screen.getByText(TWICE)).toBeOnTheScreen()
  expect(screen.getByText(COVERS)).toBeOnTheScreen()
})

it('leads to the phone’s settings when only those can allow it, and says nothing else', async () => {
  const openSettings = jest.spyOn(ReactNative.Linking, 'openSettings').mockResolvedValue()
  await show({ on: true, allowed: 'no' }, true)
  expect(theSwitch()).toBeChecked()
  expect(screen.getByText(REFUSED)).toBeOnTheScreen()
  for (const line of [OFF, COVERS, LEAD, TWICE]) expect(screen.queryByText(line)).toBeNull()

  await userEvent.press(screen.getByRole('button', { name: 'Open settings' }))
  expect(openSettings).toHaveBeenCalledTimes(1)
})

it('stays quiet when the phone’s settings do not open', async () => {
  jest.spyOn(ReactNative.Linking, 'openSettings').mockRejectedValue(new Error('none'))
  await show({ on: true, allowed: 'no' })
  await userEvent.press(screen.getByRole('button', { name: 'Open settings' }))
  expect(screen.getByText(REFUSED)).toBeOnTheScreen()
})

it('is one target of 44 points, and lets its words wrap instead of cutting them', async () => {
  await show({ on: true }, true)
  expect(theSwitch()).toHaveStyle({ minHeight: 44 })
  for (const text of [NAME, COVERS, LEAD, TWICE]) {
    const { props } = screen.getByText(text)
    expect(props.numberOfLines).toBeUndefined()
    expect(props.allowFontScaling).not.toBe(false)
  }
  // The drawn switch is a picture: the row takes the press and is read out.
  expect(screen.getAllByRole('switch')).toHaveLength(1)
})

it.each([
  ['dark', 'foreground'],
  ['light', 'background'],
] as const)('draws a light knob while it is off (%s)', async (scheme, token) => {
  jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue(scheme)
  await show({})
  expect(JSON.stringify(screen.toJSON())).toContain(
    `"thumbTintColor":"${rgb(colors[scheme][token])}"`,
  )
})
