import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ChatIndexPage from './page'

const authMock = vi.hoisted(() => vi.fn())
const latestMock = vi.hoisted(() => vi.fn())
const balanceMock = vi.hoisted(() => vi.fn())
const redirectMock = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`REDIRECT:${to}`)
  }),
)

vi.mock('@/auth', () => ({ auth: () => authMock() }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirectMock(to) }))
vi.mock('@/server/actions/conversations', () => ({ getLatestConversation: () => latestMock() }))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: (id: string) => balanceMock(id) }))
const dealMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/promotions', () => ({ getActiveSignupDeal: () => dealMock() }))
vi.mock('@/components/chat/full-page-chat-layout', () => ({
  FullPageChatLayout: ({
    conversation,
    tokenBalance,
    signupDeal,
  }: {
    readonly conversation: unknown
    readonly tokenBalance: number
    readonly signupDeal?: { readonly label: string } | null
  }) => (
    <p data-testid="layout">
      {String(conversation)} {tokenBalance} {signupDeal ? signupDeal.label : 'no-deal'}
    </p>
  ),
}))

describe('/chat (the Cy tab)', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'u1' } })
    latestMock.mockReset().mockResolvedValue(null)
    balanceMock.mockReset().mockResolvedValue(7)
    dealMock.mockReset().mockResolvedValue(null)
    redirectMock.mockClear()
  })

  it('sends a signed-out visitor to login', async () => {
    authMock.mockResolvedValue(null)
    await expect(ChatIndexPage()).rejects.toThrow('REDIRECT:/login')
    expect(latestMock).not.toHaveBeenCalled()
  })

  it('resumes the latest conversation', async () => {
    latestMock.mockResolvedValue({ id: 'c9', title: null, model: 'sonnet' })
    await expect(ChatIndexPage()).rejects.toThrow('REDIRECT:/chat/c9')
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
