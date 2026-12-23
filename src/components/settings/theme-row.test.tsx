import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderToString } from 'react-dom/server'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeRow } from './theme-row'

const setThemeMock = vi.fn()
let storedTheme: string | undefined

vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: storedTheme, setTheme: (next: string) => setThemeMock(next) }),
}))

beforeEach(() => {
  setThemeMock.mockReset()
  storedTheme = 'dark'
})

afterEach(() => {
  document.documentElement.className = ''
})

function renderRow(): void {
  render(
    <main>
      <ThemeRow />
    </main>,
  )
}

describe('ThemeRow', () => {
  it('offers System, Dark and Light as one radio group named Theme', () => {
    renderRow()
    const group = screen.getByRole('radiogroup', { name: 'Theme' })
    const options = screen.getAllByRole('radio')
    expect(options.map((option) => option.textContent)).toEqual(['System', 'Dark', 'Light'])
    for (const option of options) {
      expect(group).toContainElement(option)
      expect(option).toHaveClass('min-h-11')
    }
  })

  it.each([
    ['system', 'System'],
    ['dark', 'Dark'],
    ['light', 'Light'],
  ])('checks the theme in use (%s)', (theme, name) => {
    storedTheme = theme
    renderRow()
    expect(screen.getByRole('radio', { name })).toBeChecked()
    expect(screen.getAllByRole('radio', { checked: true })).toHaveLength(1)
  })

  it('applies a pick at once', async () => {
    renderRow()
    await userEvent.click(screen.getByRole('radio', { name: 'Light' }))
    expect(setThemeMock).toHaveBeenCalledExactlyOnceWith('light')
  })

  it('keeps the theme when the checked option is pressed again', async () => {
    renderRow()
    await userEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(setThemeMock).not.toHaveBeenCalled()
  })

  // The server cannot know the browser's stored theme, so it checks nothing rather than guess.
  it('checks no option in the server markup', () => {
    expect(renderToString(<ThemeRow />)).not.toContain('aria-checked="true"')
  })

  it.each(['light', 'dark'])('has no axe violations in the %s theme', async (theme) => {
    document.documentElement.className = theme
    storedTheme = theme
    renderRow()
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
