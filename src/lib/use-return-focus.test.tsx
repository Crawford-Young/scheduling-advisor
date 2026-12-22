import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useReturnFocus } from './use-return-focus'

afterEach(cleanup)

function close(hook: ReturnType<typeof useReturnFocus>): Event {
  const event = new Event('focusout', { cancelable: true })
  act(() => hook.onCloseAutoFocus(event))
  return event
}

describe('useReturnFocus', () => {
  it('refocuses the element that had focus when remembered, and takes over from Radix', () => {
    render(<button type="button">opener</button>)
    const opener = screen.getByRole('button', { name: 'opener' })
    const { result } = renderHook(() => useReturnFocus())
    opener.focus()
    act(() => result.current.remember())
    opener.blur()

    const event = close(result.current)
    expect(opener).toHaveFocus()
    expect(event.defaultPrevented).toBe(true)
  })

  it('leaves Radix alone when nothing but the body had focus', () => {
    const { result } = renderHook(() => useReturnFocus())
    act(() => result.current.remember())
    expect(close(result.current).defaultPrevented).toBe(false)
  })

  it('leaves Radix alone when the opener has left the page', () => {
    const { unmount } = render(<button type="button">gone</button>)
    const opener = screen.getByRole('button', { name: 'gone' })
    const { result } = renderHook(() => useReturnFocus())
    opener.focus()
    act(() => result.current.remember())
    unmount()
    expect(close(result.current).defaultPrevented).toBe(false)
  })

  // A dialog whose content takes no onCloseAutoFocus (the library FormDialog)
  // is refocused from code once it has closed.
  it('restores focus to the remembered opener without a close event, once', () => {
    render(<button type="button">restored</button>)
    const opener = screen.getByRole('button', { name: 'restored' })
    const { result } = renderHook(() => useReturnFocus())
    opener.focus()
    act(() => result.current.remember())
    opener.blur()

    act(() => result.current.restore())
    expect(opener).toHaveFocus()
    opener.blur()
    act(() => result.current.restore())
    expect(opener).not.toHaveFocus()
  })

  it('restores nothing when the opener has left the page', () => {
    const { unmount } = render(<button type="button">left</button>)
    const opener = screen.getByRole('button', { name: 'left' })
    const { result } = renderHook(() => useReturnFocus())
    opener.focus()
    act(() => result.current.remember())
    unmount()
    act(() => result.current.restore())
    expect(document.body).toHaveFocus()
  })

  it('forgets the opener once used', () => {
    render(<button type="button">once</button>)
    const opener = screen.getByRole('button', { name: 'once' })
    const { result } = renderHook(() => useReturnFocus())
    opener.focus()
    act(() => result.current.remember())
    close(result.current)
    expect(close(result.current).defaultPrevented).toBe(false)
  })
})
