import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { createStoredFlag } from './create-stored-flag'

afterEach(() => window.localStorage.clear())

describe('createStoredFlag', () => {
  it('keeps each flag under its own key, with its own in-memory fallback', () => {
    const a = createStoredFlag('test:flag-a')
    const b = createStoredFlag('test:flag-b')
    const hookA = renderHook(() => a())
    const hookB = renderHook(() => b())

    act(() => hookA.result.current[1](true))
    expect(window.localStorage.getItem('test:flag-a')).toBe('1')
    expect(window.localStorage.getItem('test:flag-b')).toBeNull()
    expect(hookA.result.current[0]).toBe(true)
    expect(hookB.result.current[0]).toBe(false)
  })

  it('reads only the stored value "1" as set', () => {
    window.localStorage.setItem('test:flag-c', 'yes')
    const useFlag = createStoredFlag('test:flag-c')
    const { result } = renderHook(() => useFlag())
    expect(result.current[0]).toBe(false)
  })
})
