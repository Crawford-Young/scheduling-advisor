import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { act } from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { HeldButton } from './held-button'

function served(button: React.JSX.Element): HTMLElement {
  const container = document.createElement('div')
  container.innerHTML = renderToString(button)
  return container
}

describe('HeldButton', () => {
  it('is marked unavailable in the server HTML, and stays focusable', () => {
    const button = served(<HeldButton>Go</HeldButton>).querySelector('button')!

    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).not.toHaveAttribute('disabled')
  })

  it('keeps the same node and its focus when the page starts running', async () => {
    const container = served(<HeldButton>Go</HeldButton>)
    document.body.append(container)
    const before = container.querySelector('button')!
    before.focus()

    const root = await act(async () => hydrateRoot(container, <HeldButton>Go</HeldButton>))

    expect(container.querySelector('button')).toBe(before)
    expect(before).toHaveFocus()
    expect(before).not.toHaveAttribute('aria-disabled')
    act(() => root.unmount())
    container.remove()
  })

  it('is never marked unavailable when rendered on a page already running', () => {
    const container = document.createElement('div')
    const root = createRoot(container)

    flushSync(() => root.render(<HeldButton>Go</HeldButton>))

    expect(container.querySelector('button')).not.toHaveAttribute('aria-disabled')
    act(() => root.unmount())
  })

  it('looks unavailable too when asked, until the page starts running', async () => {
    const button = <HeldButton dimmed>Go</HeldButton>
    const container = served(button)
    const before = container.querySelector('button')!
    expect(before).toBeDisabled()

    const root = await act(async () => hydrateRoot(container, button))

    expect(container.querySelector('button')).toBe(before)
    expect(before).toBeEnabled()
    act(() => root.unmount())
  })

  it('keeps the caller’s disabled on a dimmed button once running', () => {
    render(
      <HeldButton dimmed disabled>
        Busy
      </HeldButton>,
    )

    expect(screen.getByRole('button', { name: 'Busy' })).toBeDisabled()
  })

  it('takes presses once running', async () => {
    const onClick = vi.fn()
    render(<HeldButton onClick={onClick}>Go</HeldButton>)

    await userEvent.click(screen.getByRole('button', { name: 'Go' }))

    expect(onClick).toHaveBeenCalledOnce()
  })

  it('leaves the caller’s disabled and aria-disabled in charge once running', () => {
    render(
      <>
        <HeldButton disabled>Busy</HeldButton>
        <HeldButton aria-disabled>Marked</HeldButton>
      </>,
    )

    expect(screen.getByRole('button', { name: 'Busy' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Marked' })).toHaveAttribute('aria-disabled', 'true')
  })
})
