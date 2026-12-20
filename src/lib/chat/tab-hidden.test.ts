import { afterEach, describe, expect, it, vi } from 'vitest'
import { isTabHidden } from './tab-hidden'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('isTabHidden', () => {
  it('is true only while the document is hidden', () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    visibility.mockReturnValue('hidden')
    expect(isTabHidden()).toBe(true)
    visibility.mockReturnValue('visible')
    expect(isTabHidden()).toBe(false)
  })

  it('is false where there is no document (the server)', () => {
    vi.stubGlobal('document', undefined)
    expect(isTabHidden()).toBe(false)
  })
})
