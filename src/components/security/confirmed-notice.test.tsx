import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/lib/ui'
import { ConfirmedNotice } from './confirmed-notice'

vi.mock('@/lib/ui', () => ({ toast: { success: vi.fn() } }))

const at = (): string =>
  `${window.location.pathname}${window.location.search}${window.location.hash}`

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
})

describe('ConfirmedNotice', () => {
  it('says nothing has changed yet, and takes the mark off the address', async () => {
    window.history.replaceState(null, '', '/settings?tab=a&confirmed=1#security')
    render(<ConfirmedNotice />)
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce())
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toMatch(/Nothing has changed yet/)
    expect(at()).toBe('/settings?tab=a#security')
  })

  it('says nothing on any other visit, or once the page has gone', () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', '/settings?tab=a')
    render(<ConfirmedNotice />)
    window.history.replaceState(null, '', '/settings?confirmed=1')
    render(<ConfirmedNotice />).unmount()
    vi.runAllTimers()
    vi.useRealTimers()
    expect(toast.success).not.toHaveBeenCalled()
    expect(at()).toBe('/settings?confirmed=1')
  })
})
