import { renderHook } from '@testing-library/react-native'
import * as ReactNative from 'react-native'
import { colors, rgb } from './tokens'
import { useTheme } from './useTheme'

afterEach(() => jest.restoreAllMocks())

describe('useTheme', () => {
  it.each([
    ['light', 'light'],
    ['dark', 'dark'],
    [null, 'light'],
  ] as const)('gives the %s system setting the %s colours', async (system, expected) => {
    jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue(system)

    const { result } = await renderHook(() => useTheme())

    expect(result.current.scheme).toBe(expected)
    expect(result.current.color('background')).toBe(rgb(colors[expected].background))
  })
})
