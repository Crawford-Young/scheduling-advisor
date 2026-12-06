import { afterEach, describe, expect, it, vi } from 'vitest'
import { isChatOpen, isChatOpenOnServer, setChatOpen, subscribeToChatOpen } from './chat-open'

// The chat popup publishes whether its panel is open, so a modal elsewhere in
// the layout (the sharing setup step) can wait instead of covering it.

afterEach(() => {
  setChatOpen(false)
})

describe('chat-open store', () => {
  it('starts closed, and is always closed on the server', () => {
    expect(isChatOpen()).toBe(false)
    expect(isChatOpenOnServer()).toBe(false)
  })

  it('tells each subscriber when the panel opens and closes', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeToChatOpen(listener)
    setChatOpen(true)
    expect(isChatOpen()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    setChatOpen(false)
    expect(isChatOpen()).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('does not notify when the state does not change', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeToChatOpen(listener)
    setChatOpen(false)
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('stops notifying after unsubscribe', () => {
    const listener = vi.fn()
    subscribeToChatOpen(listener)()
    setChatOpen(true)
    expect(listener).not.toHaveBeenCalled()
  })
})
