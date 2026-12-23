import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DayOverridesSection } from './day-overrides-section'

const HOURS = { wake: 480, sleep: 1320 } as const

function renderSection(): void {
  render(
    <main>
      <h1>Settings</h1>
      <DayOverridesSection
        overrides={{ '3': HOURS }}
        defaults={HOURS}
        use24h={false}
        onChange={vi.fn()}
      />
    </main>,
  )
}

afterEach(() => {
  document.documentElement.className = ''
})

describe('DayOverridesSection layout', () => {
  // Beside its label on a phone, the hours and Clear squeezed the day's name.
  it("gives a day's hours their own line on phones, where Clear can wrap", () => {
    renderSection()
    const controls = screen.getByRole('button', { name: 'Clear Wednesday' }).parentElement
    expect(controls).toHaveClass('flex', 'flex-wrap')
    expect(controls?.parentElement).toHaveClass('max-md:w-full')
  })

  it.each(['light', 'dark'])('has no axe violations in the %s theme', async (theme) => {
    document.documentElement.className = theme
    renderSection()
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
