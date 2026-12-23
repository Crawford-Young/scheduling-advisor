import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AppThemeToggle } from './app-theme-toggle'

const theme = vi.hoisted(() => ({ resolved: 'dark', setTheme: vi.fn() }))
vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: theme.resolved, setTheme: theme.setTheme }),
}))

describe('AppThemeToggle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['dark', 'light'],
    ['light', 'dark'],
  ])('on the %s theme asks for the %s one', async (resolved, asked) => {
    theme.resolved = resolved
    render(<AppThemeToggle />)
    await userEvent.click(screen.getByRole('button', { name: 'Toggle theme' }))
    expect(theme.setTheme).toHaveBeenCalledExactlyOnceWith(asked)
  })

  it('is a full tap target and keeps the classes it is given', () => {
    render(<AppThemeToggle className="absolute" />)
    expect(screen.getByRole('button', { name: 'Toggle theme' })).toHaveClass('size-11', 'absolute')
  })

  it('has no axe violations', async () => {
    const { container } = render(<AppThemeToggle />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
