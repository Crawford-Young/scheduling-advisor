import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }))

vi.mock('@/lib/client-error', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-error')>()),
  sendClientError: mockSend,
}))

const { BrowserErrorReporter } = await import('@/components/providers/browser-error-reporter')

afterEach(() => {
  mockSend.mockReset()
})

describe('BrowserErrorReporter', () => {
  it('renders nothing', () => {
    const { container } = render(<BrowserErrorReporter />)
    expect(container).toBeEmptyDOMElement()
  })

  it('reports a window error with the current path', () => {
    render(<BrowserErrorReporter />)
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }))
    expect(mockSend).toHaveBeenCalledWith({
      kind: 'error',
      message: 'boom',
      page: window.location.pathname,
    })
  })

  it('reports an unhandled rejection', () => {
    render(<BrowserErrorReporter />)
    const event = Object.assign(new Event('unhandledrejection'), { reason: new Error('nope') })
    window.dispatchEvent(event)
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'unhandledrejection', message: 'nope' }),
    )
  })

  it('stops listening once unmounted', () => {
    const { unmount } = render(<BrowserErrorReporter />)
    unmount()
    window.dispatchEvent(new ErrorEvent('error', { message: 'after' }))
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'x' }))
    expect(mockSend).not.toHaveBeenCalled()
  })
})
