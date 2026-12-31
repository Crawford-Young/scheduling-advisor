import { fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusInPlace, focusMain } from './focus-in-place'

describe('focusInPlace', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  })

  it.each([
    ['pointerDown', true],
    ['keyDown', false],
  ] as const)('after a %s focuses with preventScroll %s', (input, preventScroll) => {
    const button = document.body.appendChild(document.createElement('button'))
    const focus = vi.spyOn(button, 'focus')
    fireEvent[input](document.body, { key: 'Enter' })

    focusInPlace(button)

    expect(focus).toHaveBeenCalledWith({ preventScroll })
  })

  it('focuses the main content and leaves its attributes as they were', () => {
    const main = document.body.appendChild(document.createElement('main'))
    main.tabIndex = 0
    const before = main.outerHTML

    focusMain()

    expect(main).toHaveFocus()
    expect(main.outerHTML).toBe(before)
  })

  it('does nothing without a target', () => {
    focusMain()
    focusInPlace(null)

    expect(document.body).toHaveFocus()
  })

  it('loads where there is no document', async () => {
    vi.stubGlobal('document', undefined)
    vi.resetModules()

    await expect(import('./focus-in-place')).resolves.toHaveProperty('focusInPlace')
  })
})
