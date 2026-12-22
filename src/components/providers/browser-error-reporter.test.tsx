import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'

const { mockSend, toastError } = vi.hoisted(() => ({ mockSend: vi.fn(), toastError: vi.fn() }))
vi.mock('@/lib/ui', () => ({ toast: { error: toastError } }))

vi.mock('@/lib/client-error', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-error')>()),
  sendClientError: mockSend,
}))

const { BrowserErrorReporter } = await import('@/components/providers/browser-error-reporter')

afterEach(() => {
  mockSend.mockReset()
  toastError.mockReset()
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

  it('says the app was updated when an older build’s action rejects uncaught (cybond-specs#49)', () => {
    render(<BrowserErrorReporter />)
    const reason = new UnrecognizedActionError('Server Action not found')
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }))
    expect(toastError).toHaveBeenCalledOnce()
    expect(toastError.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    expect(mockSend).toHaveBeenCalledOnce()
  })

  it('shows no notice for any other window error', () => {
    render(<BrowserErrorReporter />)
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom', error: new Error('boom') }))
    expect(toastError).not.toHaveBeenCalled()
  })

  it('stops listening once unmounted', () => {
    const { unmount } = render(<BrowserErrorReporter />)
    unmount()
    window.dispatchEvent(new ErrorEvent('error', { message: 'after' }))
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'x' }))
    expect(mockSend).not.toHaveBeenCalled()
  })
})
