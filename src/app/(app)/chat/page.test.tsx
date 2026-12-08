import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ChatIndexPage from './page'

const authMock = vi.hoisted(() => vi.fn())
const recentMock = vi.hoisted(() => vi.fn())
const balanceMock = vi.hoisted(() => vi.fn())
const redirectMock = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`REDIRECT:${to}`)
  }),
)

vi.mock('@/auth', () => ({ auth: () => authMock() }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirectMock(to) }))
vi.mock('@/server/queries/conversations', () => ({
  listRecentConversations: (limit: number) => recentMock(limit),
}))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: (id: string) => balanceMock(id) }))
const dealMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/promotions', () => ({ getActiveSignupDeal: () => dealMock() }))
vi.mock('@/components/chat/recent-conversations', () => ({
  RecentConversations: ({
    conversations,
  }: {
    readonly conversations: readonly { readonly id: string }[]
  }) => <p data-testid="recent">{conversations.map((c) => c.id).join(',')}</p>,
}))
vi.mock('@/components/chat/full-page-chat-layout', () => ({
  FullPageChatLayout: ({
    conversation,
    tokenBalance,
    signupDeal,
    emptyState,
  }: {
    readonly conversation: unknown
    readonly tokenBalance: number
    readonly signupDeal?: { readonly label: string } | null
    readonly emptyState?: React.ReactNode
  }) => (
    <div>
      <p data-testid="layout">
        {String(conversation)} {tokenBalance} {signupDeal ? signupDeal.label : 'no-deal'}
      </p>
      {emptyState}
    </div>
  ),
}))

const EARLIER = { id: 'c9', title: 'Planning', type: 'general' }
const OLDER = { id: 'c3', title: null, type: 'check_in' }

describe('/chat (the general page, URL only)', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'u1' } })
    recentMock.mockReset().mockResolvedValue([])
    balanceMock.mockReset().mockResolvedValue(7)
    dealMock.mockReset().mockResolvedValue(null)
    redirectMock.mockClear()
  })

  it('sends a signed-out visitor to login', async () => {
    authMock.mockResolvedValue(null)
    await expect(ChatIndexPage()).rejects.toThrow('REDIRECT:/login')
    expect(recentMock).not.toHaveBeenCalled()
  })

  it('never opens a past conversation, even when one exists', async () => {
    recentMock.mockResolvedValue([EARLIER])
    render(await ChatIndexPage())
    expect(redirectMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('layout')).toHaveTextContent('null 7 no-deal')
  })

  it('lists the recent conversations beside the new chat', async () => {
    recentMock.mockResolvedValue([EARLIER, OLDER])
    render(await ChatIndexPage())
    expect(screen.getByTestId('recent')).toHaveTextContent('c9,c3')
    // Five: enough to pick up where you left off; the rest is behind "All reflections".
    expect(recentMock).toHaveBeenCalledWith(5)
  })

  it('opens a fresh chat with no conversation row when there is none', async () => {
    render(await ChatIndexPage())
    expect(screen.getByTestId('layout')).toHaveTextContent('null 7 no-deal')
    expect(balanceMock).toHaveBeenCalledWith('u1')
  })

  it('passes the active signup deal for the top-up note (cybond-specs#21)', async () => {
    dealMock.mockResolvedValue({ label: 'Launch week', tokens: 50 })
    render(await ChatIndexPage())
    expect(screen.getByTestId('layout')).toHaveTextContent('null 7 Launch week')
  })
})
