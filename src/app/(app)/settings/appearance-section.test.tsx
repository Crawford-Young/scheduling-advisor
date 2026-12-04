import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { AppearanceSection } from './appearance-section'

const SWITCH_NAME = 'Show intro animation'

function introSwitch(): HTMLElement {
  return screen.getByRole('switch', { name: SWITCH_NAME })
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('AppearanceSection — Show intro animation (#128)', () => {
  it('is off once the intro has played', () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'off')
    render(<AppearanceSection />)
    expect(introSwitch()).toHaveAttribute('aria-checked', 'false')
  })

  it('is on while the intro is still due to play', () => {
    render(<AppearanceSection />)
    expect(introSwitch()).toHaveAttribute('aria-checked', 'true')
  })

  it('turning it on saves the choice, so the intro plays on the next load', async () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'off')
    render(<AppearanceSection />)
    await userEvent.click(introSwitch())
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('on')
    expect(introSwitch()).toHaveAttribute('aria-checked', 'true')
  })

  it('turning it off saves that too', async () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'on')
    render(<AppearanceSection />)
    await userEvent.click(introSwitch())
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
    expect(introSwitch()).toHaveAttribute('aria-checked', 'false')
  })

  it('explains that it plays once and respects reduced motion', () => {
    render(<AppearanceSection />)
    expect(introSwitch()).toHaveAccessibleDescription(/next time you open cybond/i)
    expect(introSwitch()).toHaveAccessibleDescription(/reduced motion/i)
  })

  it('sets the label beside the switch and the help text under the label', () => {
    render(<AppearanceSection />)
    const row = introSwitch().parentElement as HTMLElement
    const label = screen.getByText(SWITCH_NAME, { selector: 'label' })
    const help = screen.getByText(/next time you open cybond/i)
    // One two-column row: switch then label on a shared centre line; the help
    // text takes the full width at phone size and sits under the label from sm.
    expect(row.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['grid', 'grid-cols-[auto_1fr]', 'items-center']),
    )
    expect(Array.from(row.children)).toEqual([introSwitch(), label, help])
    expect(help.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['col-span-full', 'sm:col-start-2', 'max-w-prose']),
    )
  })

  it('is disabled, with the reason, when the browser blocks storage', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    render(<AppearanceSection />)
    expect(introSwitch()).toBeDisabled()
    expect(screen.getByText(/browser is blocking site storage/i)).toBeInTheDocument()
  })

  it('says so, and keeps the old state, when the browser refuses the write', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: () => 'off',
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    } as unknown as Storage)
    render(<AppearanceSection />)
    await userEvent.click(introSwitch())
    expect(screen.getByRole('alert')).toHaveTextContent(/could not save/i)
    expect(introSwitch()).toHaveAttribute('aria-checked', 'false')
  })

  it('has no axe violations', async () => {
    const { container } = render(<AppearanceSection />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
