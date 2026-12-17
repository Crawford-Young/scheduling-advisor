import { render } from '@testing-library/react'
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

  it('leaves /reflections alone with no hash or another hash', () => {
    render(<CheckInHashRedirect />)
    window.location.hash = '#other'
    render(<CheckInHashRedirect />)
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it('renders nothing', () => {
    const { container } = render(<CheckInHashRedirect />)
    expect(container).toBeEmptyDOMElement()
  })
})
