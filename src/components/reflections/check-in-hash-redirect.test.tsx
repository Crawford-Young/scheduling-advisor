import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CheckInHashRedirect } from './check-in-hash-redirect'

const replaceMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: replaceMock }) }))

beforeEach(() => replaceMock.mockReset())
afterEach(() => {
  window.location.hash = ''
})

describe('CheckInHashRedirect (#818)', () => {
  it('sends an old #day-check-in bookmark to /check-in', () => {
    window.location.hash = '#day-check-in'
    render(<CheckInHashRedirect />)
    expect(replaceMock).toHaveBeenCalledExactlyOnceWith('/check-in')
  })

  // Your days moved too (cybond-specs#55). The hash is kept; /check-in's
  // ScrollToHash does the scrolling, since Next drops it behind loading.tsx.
  it('sends an old #your-days bookmark to /check-in#your-days', () => {
    window.location.hash = '#your-days'
    render(<CheckInHashRedirect />)
    expect(replaceMock).toHaveBeenCalledExactlyOnceWith('/check-in#your-days')
  })

  it('leaves /reflections alone with no hash or another hash', () => {
    render(<CheckInHashRedirect />)
    window.location.hash = '#other'
    render(<CheckInHashRedirect />)
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it('also catches the hash arriving while the page is open, and stops after unmount', () => {
    const { unmount } = render(<CheckInHashRedirect />)
    expect(replaceMock).not.toHaveBeenCalled()
    act(() => {
      window.location.hash = '#day-check-in'
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(replaceMock).toHaveBeenCalledExactlyOnceWith('/check-in')
    unmount()
    act(() => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(replaceMock).toHaveBeenCalledTimes(1)
  })

  it('renders nothing', () => {
    const { container } = render(<CheckInHashRedirect />)
    expect(container).toBeEmptyDOMElement()
  })
})
