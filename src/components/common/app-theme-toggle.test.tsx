import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AppThemeToggle } from '@/components/common/app-theme-toggle'

const { useTheme, setTheme } = vi.hoisted(() => ({ useTheme: vi.fn(), setTheme: vi.fn() }))
vi.mock('next-themes', () => ({ useTheme }))

describe('AppThemeToggle', () => {
  beforeEach(() => {
    setTheme.mockReset()
  })

  it.each([
    ['dark', 'light'],
    ['light', 'dark'],
  ])('switches from the %s theme on screen to %s', async (resolvedTheme, next) => {
    // A visitor on "system" has no light/dark `theme`: only `resolvedTheme` says what is on screen.
    useTheme.mockReturnValue({ theme: 'system', resolvedTheme, setTheme })
    render(<AppThemeToggle />)
    await userEvent.click(screen.getByRole('button', { name: 'Toggle theme' }))
    expect(setTheme).toHaveBeenCalledExactlyOnceWith(next)
  })

  it('takes a class for its place on the page', () => {
    useTheme.mockReturnValue({ resolvedTheme: 'dark', setTheme })
    render(<AppThemeToggle className="absolute" />)
    expect(screen.getByRole('button', { name: 'Toggle theme' })).toHaveClass('absolute')
  })

  it('has no axe violations', async () => {
    useTheme.mockReturnValue({ resolvedTheme: 'dark', setTheme })
    const { container } = render(<AppThemeToggle />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
