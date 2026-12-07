import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import { ScrollToHash } from '@/app/(app)/settings/scroll-to-hash'

describe('ScrollToHash', () => {
  const scrollIntoView = vi.fn()
  beforeEach(() => {
    scrollIntoView.mockReset()
    document.body.innerHTML = '<section id="integrations"></section>'
    document.getElementById('integrations')!.scrollIntoView = scrollIntoView
  })
  afterEach(() => {
    window.location.hash = ''
  })

  it('scrolls the hashed section into view on mount', () => {
    window.location.hash = '#integrations'
    render(<ScrollToHash />)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' })
  })

  it('does nothing without a hash or for an unknown id', () => {
    render(<ScrollToHash />)
    window.location.hash = '#nope'
    render(<ScrollToHash />)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('ignores a malformed fragment instead of throwing', () => {
    window.location.hash = '#%'
    expect(() => render(<ScrollToHash />)).not.toThrow()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('scrolls again when the hash changes, and stops listening on unmount', () => {
    const { unmount } = render(<ScrollToHash />)
    window.location.hash = '#integrations'
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    unmount()
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })
})
