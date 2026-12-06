import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FeedbackSlot } from './feedback-slot'

const { mockAuth, mockConfigured, envMock } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockConfigured: vi.fn(),
  envMock: {} as Record<string, string | undefined>,
}))

vi.mock('@/auth', () => ({ auth: () => mockAuth() }))
vi.mock('@/env', () => ({ env: envMock }))
vi.mock('@/server/feedback', () => ({
  isFeedbackConfigured: () => mockConfigured(),
  isFeedbackAdmin: (email: string | null | undefined) => email === 'owner@example.com',
}))
// Surfaces the data prop, not just identity.
vi.mock('./feedback-report-button', () => ({
  FeedbackReportButton: ({ buildSha }: { readonly buildSha?: string }) => (
    <button type="button" data-build-sha={buildSha ?? ''}>
      Report
    </button>
  ),
}))

async function renderSlot(): Promise<HTMLElement> {
  const { container } = render(<>{await FeedbackSlot()}</>)
  return container
}

describe('FeedbackSlot', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockConfigured.mockReturnValue(true)
    envMock.VERCEL_GIT_COMMIT_SHA = 'abc123'
  })

  it('renders the Report button with the build sha for an admin', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1', email: 'owner@example.com' } })
    await renderSlot()
    expect(screen.getByRole('button', { name: 'Report' })).toHaveAttribute(
      'data-build-sha',
      'abc123',
    )
  })

  it('renders nothing for a signed-in non-admin', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u2', email: 'someone@example.com' } })
    expect(await renderSlot()).toBeEmptyDOMElement()
  })

  it('renders nothing when signed out', async () => {
    mockAuth.mockResolvedValue(null as never)
    expect(await renderSlot()).toBeEmptyDOMElement()
  })

  it('renders nothing, without a session lookup, while the env is unset', async () => {
    mockConfigured.mockReturnValue(false)
    expect(await renderSlot()).toBeEmptyDOMElement()
    expect(mockAuth).not.toHaveBeenCalled()
  })
})
