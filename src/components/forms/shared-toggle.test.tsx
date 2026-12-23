import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { SharedToggle } from './shared-toggle'

// cybond-specs#8: on a Busy or Private event the toggles stay focusable but
// inert (aria-disabled + one hint). Fading alone was hard to see in the light
// theme, so the disabled look is a muted icon in a dashed outline instead,
// never an opacity fade (which also drags the icon under 3:1).

const HINT_ID = 'sharing-hint'

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

function renderToggle(disabledHintId: string | null, onSharedChange = vi.fn()): HTMLElement {
  render(
    <main>
      <p id={HINT_ID}>Details are only shared on Public or Friends events</p>
      <SharedToggle
        subject="location"
        shared
        onSharedChange={onSharedChange}
        disabledHintId={disabledHintId}
      />
    </main>,
  )
  return screen.getByRole('button', { name: 'Share location' })
}

describe('SharedToggle tooltip', () => {
  it('shows its name on keyboard focus, and stays described by the hint', async () => {
    const toggle = renderToggle(HINT_ID)
    await userEvent.tab()
    expect(toggle).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Share location')
    expect(toggle).toHaveAccessibleDescription(
      'Details are only shared on Public or Friends events',
    )
  })
})

describe('SharedToggle disabled treatment', () => {
  it('is aria-disabled, described by the hint, and keeps its value on click', async () => {
    const onSharedChange = vi.fn()
    const toggle = renderToggle(HINT_ID, onSharedChange)
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(toggle).toHaveAccessibleDescription(
      'Details are only shared on Public or Friends events',
    )
    expect(toggle).toBeEnabled()
    await userEvent.click(toggle)
    expect(onSharedChange).not.toHaveBeenCalled()
  })

  it('shows disabled as a muted icon in a dashed outline, not a fade', () => {
    const toggle = renderToggle(HINT_ID)
    expect(toggle).toHaveClass(
      'aria-disabled:text-muted-foreground',
      'aria-disabled:border',
      'aria-disabled:border-dashed',
      'aria-disabled:hover:bg-transparent',
    )
    expect(toggle.className).not.toMatch(/aria-disabled:opacity/)
  })

  it('toggles when sharing applies', async () => {
    const onSharedChange = vi.fn()
    const toggle = renderToggle(null, onSharedChange)
    expect(toggle).toHaveAttribute('aria-disabled', 'false')
    await userEvent.click(toggle)
    expect(onSharedChange).toHaveBeenCalledWith(false)
  })

  it('has no axe violations disabled, in either theme', async () => {
    renderToggle(HINT_ID)
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
})
