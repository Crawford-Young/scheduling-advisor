import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { expect, it, vi } from 'vitest'
import CancelResetPage, { metadata } from './page'

vi.mock('@/server/actions/mfa-reset', () => ({ cancelResetByLink: vi.fn() }))

it('asks before it cancels, and stays out of search results', async () => {
  const { container } = render(<CancelResetPage />)
  expect(screen.getByRole('heading', { name: 'Cancel the reset?' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Cancel the reset' })).toBeEnabled()
  expect(metadata.robots).toEqual({ index: false, follow: false })
  expect(await axe(container)).toHaveNoViolations()
})
