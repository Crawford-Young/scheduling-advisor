import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import NewChatPage from './page'

const authMock = vi.hoisted(() => vi.fn())
const balanceMock = vi.hoisted(() => vi.fn())
const redirectMock = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`REDIRECT:${to}`)
  }),
)

vi.mock('@/auth', () => ({ auth: () => authMock() }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirectMock(to) }))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: (id: string) => balanceMock(id) }))
const dealMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/promotions', () => ({ getActiveSignupDeal: () => dealMock() }))
const layoutPropsMock = vi.hoisted(() => vi.fn())
vi.mock('@/components/chat/full-page-chat-layout', () => ({
  FullPageChatLayout: (props: {
    readonly conversation: unknown
    readonly initialMessages: readonly unknown[]
    readonly tokenBalance: number
    readonly signupDeal?: { readonly label: string } | null
  }) => {
    layoutPropsMock(props)
    return (
      <p data-testid="layout">
        {String(props.conversation)} {props.initialMessages.length} {props.tokenBalance}{' '}
        {props.signupDeal ? props.signupDeal.label : 'no-deal'}
      </p>
    )
  },
}))

describe('/chat/new (the new chat that "New conversation" on Reflections opens)', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'u1' } })
    balanceMock.mockReset().mockResolvedValue(7)
    dealMock.mockReset().mockResolvedValue(null)
    redirectMock.mockClear()
    layoutPropsMock.mockClear()
  })

  it('sends a signed-out visitor to login', async () => {
    authMock.mockResolvedValue(null)
    await expect(NewChatPage()).rejects.toThrow('REDIRECT:/login')
    expect(balanceMock).not.toHaveBeenCalled()
  })

  // #251: opening it writes nothing; the row is created on the first message.
  it('opens a fresh chat with no conversation row and no history', async () => {
    render(await NewChatPage())
    expect(redirectMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('layout')).toHaveTextContent('null 0 7 no-deal')
    expect(balanceMock).toHaveBeenCalledWith('u1')
  })

  it('hands the layout only the fresh chat: the conversation list lives on Reflections', async () => {
    render(await NewChatPage())
    const [props] = layoutPropsMock.mock.calls[0] as [Record<string, unknown>]
    expect(Object.keys(props).sort()).toEqual([
      'conversation',
      'initialMessages',
      'signupDeal',
      'tokenBalance',
    ])
  })

  it('passes the active signup deal for the top-up note (cybond-specs#21)', async () => {
    dealMock.mockResolvedValue({ label: 'Launch week', tokens: 50 })
    render(await NewChatPage())
    expect(screen.getByTestId('layout')).toHaveTextContent('null 0 7 Launch week')
  })
})
