import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import ChatLayout from './layout'

describe('ChatLayout', () => {
  function surface(): HTMLElement {
    render(
      <ChatLayout>
        <p>chat body</p>
      </ChatLayout>,
    )
    return screen.getByText('chat body').parentElement as HTMLElement
  }

  it('fills the shell as a full-height column', () => {
    expect(surface().className.split(/\s+/)).toEqual(
      expect.arrayContaining(['flex', 'h-full', 'flex-col']),
    )
  })

  it('takes no size from its history, so the shell wrapper never grows past main', () => {
    expect(surface().className.split(/\s+/)).toContain('contain-size')
  })

  it('keeps a minimum height in a short window, so the page scrolls instead of the messages vanishing', () => {
    expect(surface().className.split(/\s+/)).toContain('[@media(height<18rem)]:min-h-64')
  })

  it('tells the shell the Cy fab is hidden here, so no fab clearance is padded under it', () => {
    expect(surface()).toHaveAttribute('data-no-fab')
  })
})
