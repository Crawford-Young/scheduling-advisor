import * as React from 'react'
import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ProfileLoading from './loading'

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ViewTransition: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

describe('ProfileLoading', () => {
  it('keeps the page container and its 24px/32px header-to-week gap', () => {
    const { container } = render(<ProfileLoading />)

    const outer = container.firstElementChild as HTMLElement
    expect(outer).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6', 'sm:space-y-8')
    expect(outer).toHaveAttribute('aria-busy', 'true')
  })

  it('stands a 64px avatar circle beside the name lines in for the identity row', () => {
    const { container } = render(<ProfileLoading />)

    const avatar = container.querySelector('.rounded-full')
    expect(avatar).toHaveClass('size-16')
    expect(avatar?.parentElement).toHaveClass('flex', 'items-center', 'gap-4')
  })

  it('stands in for the bio and member-since lines under the identity row', () => {
    const { container } = render(<ProfileLoading />)

    expect(container.querySelector('[data-testid="profile-loading-bio"]')).toHaveClass('w-full')
    expect(container.querySelector('[data-testid="profile-loading-member-since"]')).toBeTruthy()
  })

  it('reserves the 44px full-width action row on phones only', () => {
    const { container } = render(<ProfileLoading />)

    const action = container.querySelector('[data-testid="profile-loading-action"]')
    expect(action).toHaveClass('h-11', 'w-full', 'sm:hidden')
  })
})
