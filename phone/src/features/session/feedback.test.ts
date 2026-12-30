import { AccessibilityInfo } from 'react-native'
import * as Haptics from 'expo-haptics'
import { buzz, say } from './feedback'

jest.mock('expo-haptics', () => ({
  ...jest.requireActual<object>('expo-haptics'),
  impactAsync: jest.fn(async () => undefined),
  notificationAsync: jest.fn(async () => undefined),
}))

const impact = jest.mocked(Haptics.impactAsync)
const notification = jest.mocked(Haptics.notificationAsync)

beforeEach(() => jest.clearAllMocks())

describe('buzz', () => {
  it('feels different at a change and at the end', () => {
    buzz('change')
    expect(impact).toHaveBeenCalledTimes(1)
    expect(notification).not.toHaveBeenCalled()

    buzz('end')
    expect(impact).toHaveBeenCalledTimes(1)
    expect(notification).toHaveBeenCalledTimes(1)
  })

  it('stands a phone that cannot buzz', async () => {
    impact.mockRejectedValueOnce(new Error('no motor'))
    notification.mockImplementationOnce(() => {
      throw new Error('no module')
    })

    expect(() => buzz('change')).not.toThrow()
    expect(() => buzz('end')).not.toThrow()
    // A rejection nobody handles would fail the run here.
    await new Promise<void>((resolve) => setImmediate(() => resolve()))
  })
})

describe('say', () => {
  it('waits its turn behind what the screen reader is saying', () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibilityWithOptions')
    say('Rest 60 s')
    expect(announce).toHaveBeenCalledWith('Rest 60 s', { queue: true })
  })

  it('speaks without a queue where there is none, as in a browser, or not at all', () => {
    const plain = jest.spyOn(AccessibilityInfo, 'announceForAccessibility')
    plain.mockImplementation(() => undefined)
    const { announceForAccessibilityWithOptions, announceForAccessibility } = AccessibilityInfo
    try {
      Object.assign(AccessibilityInfo, { announceForAccessibilityWithOptions: undefined })
      say('Rest 60 s')
      expect(plain).toHaveBeenCalledWith('Rest 60 s')

      Object.assign(AccessibilityInfo, { announceForAccessibility: undefined })
      expect(() => say('Rest 60 s')).not.toThrow()
    } finally {
      Object.assign(AccessibilityInfo, {
        announceForAccessibilityWithOptions,
        announceForAccessibility,
      })
    }
  })
})
