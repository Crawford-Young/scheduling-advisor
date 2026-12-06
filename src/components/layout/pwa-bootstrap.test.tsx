import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const listenForInstallPrompt = vi.hoisted(() => vi.fn())
vi.mock('@/lib/install-prompt', () => ({ listenForInstallPrompt }))
const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError }))

import { PwaBootstrap } from './pwa-bootstrap'

const register = vi.fn()

function browser({ secure = true, worker = true } = {}): void {
  Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true })
  if (worker) {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { register },
      configurable: true,
    })
  }
}

describe('PwaBootstrap', () => {
  beforeEach(() => {
    register.mockReset().mockResolvedValue({})
    listenForInstallPrompt.mockReset()
    reportError.mockReset()
    vi.stubEnv('NODE_ENV', 'production')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    Reflect.deleteProperty(window, 'isSecureContext')
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it('renders nothing', () => {
    browser()
    const { container } = render(<PwaBootstrap />)
    expect(container).toBeEmptyDOMElement()
  })

  it('starts catching the install prompt for Settings', () => {
    browser()
    render(<PwaBootstrap />)
    expect(listenForInstallPrompt).toHaveBeenCalled()
  })

  it('registers the push worker for the whole site, never from the HTTP cache', () => {
    browser()
    render(<PwaBootstrap />)
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/', updateViaCache: 'none' })
  })

  it('does not register outside a production build', () => {
    vi.stubEnv('NODE_ENV', 'development')
    browser()
    render(<PwaBootstrap />)
    expect(register).not.toHaveBeenCalled()
    expect(listenForInstallPrompt).toHaveBeenCalled()
  })

  it('does not register on an insecure origin', () => {
    browser({ secure: false })
    render(<PwaBootstrap />)
    expect(register).not.toHaveBeenCalled()
  })

  it('does not register where the browser has no service workers', () => {
    browser({ worker: false })
    render(<PwaBootstrap />)
    expect(register).not.toHaveBeenCalled()
  })

  it('reports a failed registration instead of throwing', async () => {
    const failure = new Error('register failed')
    register.mockRejectedValue(failure)
    browser()
    render(<PwaBootstrap />)
    await waitFor(() => expect(reportError).toHaveBeenCalledWith(failure))
  })
})
