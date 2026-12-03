import { render, screen } from '@testing-library/react'
import { redirect } from 'next/navigation'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { auth } from '@/auth'

import HomePage, { metadata } from './page'

// next-auth's chain resolves its own nested `next/server` and fails under vitest.
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))

describe('HomePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('redirects a signed-in visitor to /calendar without rendering the public page', async () => {
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'u1' } } as never)
    const result = await HomePage()
    expect(redirect).toHaveBeenCalledWith('/calendar')
    if (result) render(result)
    expect(screen.queryByRole('heading', { level: 1, name: 'Cybond' })).not.toBeInTheDocument()
  })

  it('renders the public page for a signed-out visitor', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    render(await HomePage())
    expect(screen.getByRole('heading', { level: 1, name: 'Cybond' })).toBeInTheDocument()
    expect(redirect).not.toHaveBeenCalled()
  })
})

describe('home metadata', () => {
  it('starts its title with Cybond and describes the product in a full sentence', () => {
    expect(metadata.title).toBe('Cybond | A week calendar for your habits')
    expect(metadata.description).toBe(
      'Cybond is a week calendar for the habits you want to keep up. Give each habit a weekly target and put single or repeating events on your calendar.',
    )
  })

  // Next renders the root URL as the bare origin, with no trailing slash.
  it('points canonical and og:url at the bare canonical origin', () => {
    expect(metadata.alternates?.canonical).toBe('https://cybond.crawfordyoung.dev')
    expect(metadata.openGraph?.url).toBe('https://cybond.crawfordyoung.dev')
  })
})
