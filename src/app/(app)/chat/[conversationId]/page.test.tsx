import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ChatPage from './page'

const authMock = vi.hoisted(() => vi.fn())
const whereMock = vi.hoisted(() => vi.fn())
const messagesMock = vi.hoisted(() => vi.fn())
const balanceMock = vi.hoisted(() => vi.fn())
const reflectionMock = vi.hoisted(() => vi.fn())
const newestTurnMock = vi.hoisted(() => vi.fn())
const inFlightMock = vi.hoisted(() => vi.fn())
const titlesMock = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: () => authMock() }))
const refreshMock = vi.hoisted(() => vi.fn())
const router = vi.hoisted(() => ({ refresh: refreshMock }))
vi.mock('../loading', () => ({ default: () => <div data-testid="skeleton" /> }))
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
  notFound: vi.fn(() => {
    throw new Error('NOT_FOUND')
  }),
}))
vi.mock('@/db', () => ({
  db: { select: () => ({ from: () => ({ where: (cond: unknown) => whereMock(cond) }) }) },
}))
vi.mock('@/server/queries/conversations', () => ({
  getConversationMessages: (id: string) => messagesMock(id),
  listConversationTitles: (userId: string) => titlesMock(userId),
}))
vi.mock('@/server/queries/day-reflection', () => ({
  getDayReflection: () => reflectionMock(),
}))
// #871: the newest turn and the balance are one read (one snapshot).
const newestTurnAndBalanceMock = vi.hoisted(() =>
  vi.fn(async (userId: string, conversationId: string) => ({
    newestTurn: await newestTurnMock(userId, conversationId),
    tokenBalance: await balanceMock(userId),
  })),
)
vi.mock('@/server/queries/chat-turns', () => ({
  getNewestTurnAndBalance: newestTurnAndBalanceMock,
}))
vi.mock('@/server/chat-turn-lock', () => ({
  getChatTurnInFlight: (userId: string) => inFlightMock(userId),
}))
const walkMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/session-walk', () => ({
  readWalkOfChat: (userId: string, conversationId: string) => walkMock(userId, conversationId),
}))
// Counts the layout's mounts: a server re-render must reach a mounted chat as new props.
const layoutMounts = vi.hoisted(() => ({ count: 0 }))
vi.mock('@/components/chat/full-page-chat-layout', async () => {
  const { useEffect } = await import('react')
  function MountCounter(): null {
    useEffect(() => {
      layoutMounts.count += 1
    }, [])
    return null
  }
  return {
    FullPageChatLayout: ({
      conversation,
      tokenBalance,
      prefill,
      replyPending,
      conversations,
      walk,
      ...rest
    }: {
      readonly conversation: { readonly id: string; readonly type: string }
      readonly tokenBalance: number
      readonly prefill?: string
      readonly replyPending?: boolean
      readonly conversations?: readonly { readonly id: string }[]
      readonly walk?: { readonly eventId: string; readonly checkedIn: boolean }
    }) => (
      <div
        data-testid="layout"
        data-id={conversation.id}
        data-other-props={Object.keys(rest).join()}
        data-type={conversation.type}
        data-balance={tokenBalance}
        data-prefill={prefill ?? 'none'}
        data-reply-pending={String(replyPending)}
        data-walk={walk === undefined ? 'none' : `${walk.eventId}:${walk.checkedIn}`}
        data-conversations={conversations?.map((c) => c.id).join(',') ?? 'none'}
      >
        <MountCounter />
      </div>
    ),
  }
})

const CONVO_ID = '6f1c2a9e-3b7d-4e21-9c5a-1d2e3f4a5b6c'
const NOW = new Date('2026-12-07T20:00:00Z')

function row(type: 'check_in' | 'general'): Record<string, unknown> {
  return {
    id: CONVO_ID,
    type,
    model: null,
    title: 'December 7, 2026 daily check-in',
    createdAt: NOW,
    updatedAt: NOW,
  }
}

const REFLECTION = {
  dayLabel: 'Monday, December 7',
  events: [
    {
      id: 'e1',
      title: 'Walk',
      timeLabel: '8:00 AM',
      answer: 'did',
      note: 'Felt good',
      checkedIn: true,
      sessionCheckIn: false,
    },
  ],
}

function renderPage(seed?: string, conversationId: string = CONVO_ID): Promise<void> {
  return pageElement(seed, conversationId).then((ui) => {
    render(ui)
  })
}

function pageElement(
  seed?: string,
  conversationId: string = CONVO_ID,
): ReturnType<typeof ChatPage> {
  return ChatPage({
    params: Promise.resolve({ conversationId }),
    searchParams: Promise.resolve(seed === undefined ? {} : { seed }),
  })
}

function prefill(): string | null {
  return screen.getByTestId('layout').getAttribute('data-prefill')
}

describe('ChatPage', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'user-1' } })
    whereMock.mockReset().mockResolvedValue([row('check_in')])
    messagesMock.mockReset().mockResolvedValue([])
    balanceMock.mockReset().mockResolvedValue(4)
    reflectionMock.mockReset().mockResolvedValue(REFLECTION)
    newestTurnMock.mockReset().mockResolvedValue(undefined)
    inFlightMock.mockReset().mockResolvedValue(null)
    titlesMock.mockReset().mockResolvedValue([])
    walkMock.mockReset().mockResolvedValue(null)
    layoutMounts.count = 0
  })

  it('redirects to /login when signed out', async () => {
    authMock.mockResolvedValueOnce(null as never)
    const { redirect } = await import('next/navigation')
    await expect(renderPage()).rejects.toThrow('REDIRECT')
    expect(redirect).toHaveBeenCalledWith('/login?callbackUrl=%2Fchat%2F' + CONVO_ID)
  })

  it('is not found when the conversation is not the caller’s', async () => {
    whereMock.mockResolvedValueOnce([])
    await expect(renderPage()).rejects.toThrow('NOT_FOUND')
  })

  // #265: a typo or the retired /chat/new is not a uuid. It is a clean
  // not-found, decided before any query, so no database error is reported.
  it.each(['new', 'conv-1', `${CONVO_ID}x`, CONVO_ID.toUpperCase().replace(/-/g, '')])(
    'is not found without a query when the id %s is not a uuid',
    async (id) => {
      await expect(renderPage(undefined, id)).rejects.toThrow('NOT_FOUND')
      expect(whereMock).not.toHaveBeenCalled()
    },
  )

  it('queries an id of any uuid version, as Postgres does', async () => {
    whereMock.mockResolvedValueOnce([])
    await expect(renderPage(undefined, '00000000-0000-0000-0000-000000000001')).rejects.toThrow(
      'NOT_FOUND',
    )
    expect(whereMock).toHaveBeenCalledTimes(1)
  })

  it('renders the conversation with the caller’s balance and no prefill', async () => {
    await renderPage()
    const layout = screen.getByTestId('layout')
    expect(layout).toHaveAttribute('data-id', CONVO_ID)
    expect(layout).toHaveAttribute('data-balance', '4')
    expect(balanceMock).toHaveBeenCalledWith('user-1')
    expect(prefill()).toBe('none')
    expect(reflectionMock).not.toHaveBeenCalled()
  })

  it('hands the layout no deal to name (cybond-specs#21)', async () => {
    await renderPage()
    expect(screen.getByTestId('layout').getAttribute('data-other-props')).not.toMatch(/deal/i)
  })

  // cybond-specs#5: a walk-through says after a reload whether its session is checked in.
  it('hands the layout the session a walk-through is for, read for the caller', async () => {
    walkMock.mockResolvedValue({ eventId: 'event-1', checkedIn: true })
    await renderPage()
    expect(walkMock).toHaveBeenCalledWith('user-1', CONVO_ID)
    expect(screen.getByTestId('layout')).toHaveAttribute('data-walk', 'event-1:true')
  })

  it('hands it none for a day check-in, and looks for none in a general chat', async () => {
    await renderPage()
    expect(screen.getByTestId('layout')).toHaveAttribute('data-walk', 'none')
    walkMock.mockClear()
    whereMock.mockResolvedValue([row('general')])
    await renderPage()
    expect(walkMock).not.toHaveBeenCalled()
  })

  // #801: the page lists the caller's conversations beside the chat.
  it('hands the layout the caller’s conversation list', async () => {
    titlesMock.mockResolvedValueOnce([
      { id: 'conv-b', title: 'Newer' },
      { id: CONVO_ID, title: 'This one' },
    ])
    await renderPage()
    expect(titlesMock).toHaveBeenCalledWith('user-1')
    expect(screen.getByTestId('layout')).toHaveAttribute('data-conversations', `conv-b,${CONVO_ID}`)
  })

  // #871: two reads could straddle a reply's commit and show the reply beside
  // the balance from before its charge; one read is one snapshot.
  it('reads the newest turn and the balance in one read', async () => {
    await renderPage()
    expect(newestTurnAndBalanceMock).toHaveBeenCalledTimes(1)
    expect(newestTurnAndBalanceMock).toHaveBeenCalledWith('user-1', CONVO_ID)
  })

  // cybond-specs#29: the day reflection seeds an empty check-in chat; the
  // prompt is built on the server from the caller's own day.
  it('seeds an empty check-in chat with the day when seed=day', async () => {
    await renderPage('day')
    expect(prefill()).toBe(
      [
        'Here is how my day went (Monday, December 7):',
        '- 8:00 AM Walk: did it. Note: Felt good',
        '',
        'Help me improve my schedule going forward, and help me work through anything that frustrated me today.',
      ].join('\n'),
    )
  })

  it('does not seed a chat that already has messages', async () => {
    messagesMock.mockResolvedValueOnce([{ id: 'm1', role: 'user', content: 'hi' }])
    await renderPage('day')
    expect(prefill()).toBe('none')
    expect(reflectionMock).not.toHaveBeenCalled()
  })

  it('does not seed a general chat', async () => {
    whereMock.mockResolvedValueOnce([row('general')])
    await renderPage('day')
    expect(prefill()).toBe('none')
  })

  // cybond-specs#5: "Walk me through it" on a session page lands here.
  it('puts a first line in the composer of a new walk-through, and reads no day', async () => {
    await renderPage('session')
    expect(prefill()).toBe('Walk me through it.')
    expect(reflectionMock).not.toHaveBeenCalled()
  })

  it('puts no walk-through line in a chat already under way', async () => {
    messagesMock.mockResolvedValueOnce([{ id: 'm1', role: 'user', content: 'hi' }])
    await renderPage('session')
    expect(prefill()).toBe('none')
  })

  it('puts no walk-through line in a general chat', async () => {
    whereMock.mockResolvedValueOnce([row('general')])
    await renderPage('session')
    expect(prefill()).toBe('none')
  })

  it('ignores any other seed value', async () => {
    await renderPage('week')
    expect(prefill()).toBe('none')
  })

  it('does not seed when the day cannot be read', async () => {
    reflectionMock.mockResolvedValueOnce(null)
    await renderPage('day')
    expect(prefill()).toBe('none')
  })

  // cybond-specs#48: a reload while Cy is replying. The user turn is stored and
  // the reply is still being generated, so the layout is told to wait for it.
  describe('a reply still being generated', () => {
    function newestIsQuestion(): void {
      newestTurnMock.mockResolvedValueOnce({ role: 'user' })
    }

    function replyPending(): string | null {
      return screen.getByTestId('layout').getAttribute('data-reply-pending')
    }

    it('is pending when the newest turn is a user turn and its turn is in flight here', async () => {
      newestIsQuestion()
      inFlightMock.mockResolvedValueOnce(CONVO_ID)
      await renderPage()
      expect(newestTurnMock).toHaveBeenCalledWith('user-1', CONVO_ID)
      expect(inFlightMock).toHaveBeenCalledWith('user-1')
      expect(replyPending()).toBe('true')
    })

    it('is not pending when the newest turn is the reply', async () => {
      newestTurnMock.mockResolvedValueOnce({
        role: 'assistant',
      })
      inFlightMock.mockResolvedValueOnce(CONVO_ID)
      await renderPage()
      expect(replyPending()).toBe('false')
    })

    // #48 review: a refused, failed or deadline-cut turn stores no reply; its
    // end releases the lock. A title or model write mid-turn changes nothing.
    it('is not pending when no turn is in flight', async () => {
      newestIsQuestion()
      await renderPage()
      expect(replyPending()).toBe('false')
    })

    it('is not pending when the turn in flight is in another conversation', async () => {
      newestIsQuestion()
      inFlightMock.mockResolvedValueOnce('00000000-0000-0000-0000-000000000001')
      await renderPage()
      expect(replyPending()).toBe('false')
    })

    // #898: a Retry stores no new row, so the newest is still the old question,
    // or the marker of the turn that was cut.
    it.each(['user', 'cut_off'])(
      'is pending while a Retry runs over an old %s row',
      async (role) => {
        newestTurnMock.mockResolvedValueOnce({ role })
        inFlightMock.mockResolvedValueOnce(CONVO_ID)
        await renderPage()
        expect(replyPending()).toBe('true')
      },
    )

    // #48 review round 2: a turn frees its lock only after its reply is
    // stored, so the lock is read first: one read as free means the history
    // read after it already holds the reply.
    it('reads the lock before the messages and the newest turn', async () => {
      let free!: (value: string | null) => void
      inFlightMock.mockReturnValueOnce(
        new Promise<string | null>((resolve) => {
          free = resolve
        }),
      )
      const page = pageElement()
      await vi.waitFor(() => expect(inFlightMock).toHaveBeenCalledTimes(1))
      expect(messagesMock).not.toHaveBeenCalled()
      expect(newestTurnMock).not.toHaveBeenCalled()
      free(null)
      await page
      expect(messagesMock).toHaveBeenCalledTimes(1)
      expect(newestTurnMock).toHaveBeenCalledTimes(1)
    })

    // #48 review: the layout holds the pending state it was armed with, so it
    // is keyed by the conversation: a switch remounts it with fresh state.
    it('keys the layout by the conversation id', async () => {
      const ui = await pageElement()
      expect(ui.key).toBe(CONVO_ID)
    })

    // #237: a revalidating action or router.refresh re-renders the page mid-chat.
    // The same conversation must reach the mounted layout as new props, never
    // remount it, or the live reply and its proposal cards are gone.
    it('keeps the layout mounted through a re-render of the same conversation', async () => {
      const { rerender } = render(await pageElement())
      balanceMock.mockResolvedValue(0)
      rerender(await pageElement())
      expect(layoutMounts.count).toBe(1)
      expect(screen.getByTestId('layout')).toHaveAttribute('data-balance', '0')
    })

    it('remounts the layout for another conversation', async () => {
      const OTHER_ID = '7a2d3b0f-4c8e-4f32-8d6b-2e3f4a5b6c7d'
      const { rerender } = render(await pageElement())
      whereMock.mockResolvedValue([{ ...row('general'), id: OTHER_ID }])
      rerender(await pageElement(undefined, OTHER_ID))
      expect(layoutMounts.count).toBe(2)
    })

    // On Back, Next draws the payload it kept, whatever its age. The chat reads
    // its messages once, at mount, so an old payload must never reach it.
    it('waits for a new payload when the browser draws one it already showed', async () => {
      refreshMock.mockReset()
      const kept = await pageElement()
      render(kept).unmount()
      expect(refreshMock).not.toHaveBeenCalled()

      const { rerender } = render(kept)
      expect(screen.queryByTestId('layout')).not.toBeInTheDocument()
      expect(screen.getByTestId('skeleton')).toBeInTheDocument()
      expect(refreshMock).toHaveBeenCalledTimes(1)

      balanceMock.mockResolvedValue(0)
      rerender(await pageElement())
      expect(screen.getByTestId('layout')).toHaveAttribute('data-balance', '0')
      expect(refreshMock).toHaveBeenCalledTimes(1)
    })

    it('is not pending in an empty conversation', async () => {
      await renderPage()
      expect(replyPending()).toBe('false')
    })
  })
})
