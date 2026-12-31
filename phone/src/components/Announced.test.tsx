import { render } from '@testing-library/react-native'
import { AccessibilityInfo, Platform } from 'react-native'

import { Announced } from './Announced'

afterEach(() => jest.restoreAllMocks())

const listen = (): jest.SpyInstance =>
  jest
    .spyOn(AccessibilityInfo, 'announceForAccessibilityWithOptions')
    .mockClear()
    .mockImplementation(() => undefined)

describe('Announced on iOS', () => {
  beforeEach(() => void jest.replaceProperty(Platform, 'OS', 'ios'))

  it('waits for what is being said, and cuts nothing off', async () => {
    const say = listen()
    await render(<Announced text="Offline." className="" />)
    expect(say.mock.calls).toEqual([['Offline.', { queue: true }]])
  })

  it('says a text again only after another one, however often it is drawn', async () => {
    const say = listen()
    const { rerender } = await render(<Announced text="Offline." className="" />)
    await rerender(<Announced text="Offline." className="pt-2" />)
    expect(say).toHaveBeenCalledTimes(1)

    await rerender(<Announced text="Could not refresh." className="" />)
    await rerender(<Announced text="Offline." className="" />)
    expect(say.mock.calls.map(([text]) => text as string)).toEqual([
      'Offline.',
      'Could not refresh.',
      'Offline.',
    ])
  })
})
