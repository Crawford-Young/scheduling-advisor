import { act } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { KEPT_CHAT_PREFIXES } from '@/lib/chat/kept-chat'
import {
  DEVICE_ENDPOINT,
  installPushBrowser,
  removePushBrowser,
} from '../../../../tests/mocks/push-browser'
import MePage from './page'

const authMock = vi.fn()
const getTokenBalanceMock = vi.fn()
const getCalendarPrefsMock = vi.fn()
const getFriendCountsMock = vi.fn()
const findUserMock = vi.fn()
const getMyGearMock = vi.fn()

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({
      children,
      enter,
      default: defaultTransition,
    }: {
      readonly children: React.ReactNode
      readonly enter?: string
      readonly default?: string
    }) => (
      <div data-testid="view-transition" data-enter={enter} data-default={defaultTransition}>
        {children}
      </div>
    ),
  }
})

vi.mock('@/auth', () => ({ auth: () => authMock(), signOut: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
}))
// Sign out's push removal; the real module would load the server env.
const unsubscribeFromPush = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/push-subscriptions', () => ({
  subscribeToPush: vi.fn(),
  unsubscribeFromPush: (endpoint: string) => unsubscribeFromPush(endpoint),
}))
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: (...args: unknown[]) => getTokenBalanceMock(...args),
}))
vi.mock('@/server/queries/calendar-prefs', () => ({
  getCalendarPrefs: (...args: unknown[]) => getCalendarPrefsMock(...args),
}))
vi.mock('@/server/queries/friends', () => ({
  getFriendCounts: (...args: unknown[]) => getFriendCountsMock(...args),
}))
vi.mock('@/server/queries/gear', () => ({
  getMyGear: (...args: unknown[]) => getMyGearMock(...args),
}))
vi.mock('@/db', () => ({
  db: { query: { users: { findFirst: (...args: unknown[]) => findUserMock(...args) } } },
}))
vi.mock('@/components/layout/nav-progress', () => ({ LinkPendingReporter: () => null }))
vi.mock('@/components/me/copy-link-button', () => ({
  CopyLinkButton: ({ url }: { readonly url: string }) => (
    <button type="button" data-url={url}>
      Copy link
    </button>
  ),
}))
// The controls are a client component saving through a server action; the
// page only decides which values seed them, so the stub renders those values.
vi.mock('@/components/me/friends-see-controls', () => ({
  FriendsSeeControls: ({
    defaultVisibility,
    shareDetailsByDefault,
  }: {
    readonly defaultVisibility: string
    readonly shareDetailsByDefault: boolean
  }) => (
    <p data-testid="friends-see-controls">
      {defaultVisibility}|{String(shareDetailsByDefault)}
    </p>
  ),
}))
// My gear is a client component saving through server actions (its own test
// covers that); the page only decides which items seed it, so the stub lists them.
vi.mock('@/components/me/my-gear', () => ({
  MyGear: ({
    gear,
  }: {
    readonly gear: {
      readonly sections: readonly {
        readonly seriesId: string
        readonly title: string
        readonly items: readonly { readonly id: string; readonly name: string }[]
      }[]
      readonly other: readonly { readonly id: string; readonly name: string }[]
    }
  }) => (
    <section aria-label="My gear">
      <ul>
        {gear.sections.flatMap((section) =>
          section.items.map((item) => (
            <li key={item.id}>{`${item.name}|${section.title}|${item.id}`}</li>
          )),
        )}
        {gear.other.map((item) => (
          <li key={item.id}>{`${item.name}|Other|${item.id}`}</li>
        ))}
      </ul>
    </section>
  ),
}))
vi.mock('@/lib/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui')>()
  return {
    ...actual,
    StaggerReveal: ({
      children,
      className,
    }: {
      readonly children: React.ReactNode
      readonly className?: string
    }) => (
      <div data-testid="stagger-reveal" className={className}>
        {children}
      </div>
    ),
  }
})

const ADA = { username: 'ada', name: 'Ada Lovelace', image: null, bio: 'Counts things.' }

async function renderMe(): Promise<void> {
  render(<main>{await MePage()}</main>)
}

describe('MePage', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'user-1', name: 'Ada Lovelace' } })
    getTokenBalanceMock.mockReset().mockResolvedValue(42)
    getCalendarPrefsMock
      .mockReset()
      .mockResolvedValue({ defaultVisibility: 'friends', shareDetailsByDefault: true })
    getFriendCountsMock.mockReset().mockResolvedValue({ friends: 3, requests: 1 })
    findUserMock.mockReset().mockResolvedValue(ADA)
    getMyGearMock.mockReset().mockResolvedValue({
      sections: [
        {
          seriesId: 'series-1',
          title: 'Leg day',
          items: [{ id: 'gear-1', name: 'Bench' }],
          suggestions: [],
        },
      ],
      other: [{ id: 'gear-2', name: 'Yoga mat' }],
    })
  })

  it('redirects to /login when signed out', async () => {
    authMock.mockResolvedValue(null)
    const { redirect } = await import('next/navigation')
    await expect(MePage()).rejects.toThrow('REDIRECT')
    expect(redirect).toHaveBeenCalledWith('/login?callbackUrl=%2Fme')
  })

  it('reads every figure for the session user only', async () => {
    await renderMe()
    expect(getTokenBalanceMock).toHaveBeenCalledWith('user-1')
    expect(getFriendCountsMock).toHaveBeenCalledWith('user-1')
    expect(getCalendarPrefsMock).toHaveBeenCalledTimes(1)
    expect(findUserMock).toHaveBeenCalledTimes(1)
  })

  it('reads the gear through the owner-only query, which is handed no user id', async () => {
    await renderMe()
    expect(getMyGearMock).toHaveBeenCalledTimes(1)
    expect(getMyGearMock).toHaveBeenCalledWith()
  })

  it("seeds My gear with the session user's sections and items, in the order read", async () => {
    await renderMe()
    const items = within(screen.getByRole('region', { name: 'My gear' })).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Bench|Leg day|gear-1',
      'Yoga mat|Other|gear-2',
    ])
  })

  it('shows My gear with nothing in it for a member who lists none', async () => {
    getMyGearMock.mockResolvedValue({ sections: [], other: [] })
    await renderMe()
    const section = screen.getByRole('region', { name: 'My gear' })
    expect(within(section).queryAllByRole('listitem')).toHaveLength(0)
  })

  it('names the page with a screen-reader h1 "Me" outside the staggered column', async () => {
    await renderMe()
    const heading = screen.getByRole('heading', { level: 1, name: 'Me' })
    expect(heading).toHaveClass('sr-only')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(heading)
  })

  it('opens with the profile card: name, handle, bio and the friend preview link', async () => {
    await renderMe()
    expect(screen.getByRole('heading', { level: 2, name: 'Ada Lovelace' })).toBeInTheDocument()
    expect(screen.getByText('@ada')).toBeInTheDocument()
    expect(screen.getByText('Counts things.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Preview as a friend sees it' })).toHaveAttribute(
      'href',
      '/u/ada?as=friend',
    )
  })

  it('asks a member with no username to choose one', async () => {
    findUserMock.mockResolvedValue({ ...ADA, username: null })
    await renderMe()
    expect(screen.getByRole('link', { name: 'Choose a username' })).toHaveAttribute(
      'href',
      '/settings?from=me#profile',
    )
  })

  it('treats a missing user row as an empty profile', async () => {
    findUserMock.mockResolvedValue(undefined)
    await renderMe()
    expect(screen.getByRole('heading', { level: 2, name: 'Your profile' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Choose a username' })).toBeInTheDocument()
  })

  it('seeds "What friends see" from the calendar prefs', async () => {
    await renderMe()
    const section = screen.getByRole('region', { name: 'What friends see' })
    expect(within(section).getByTestId('friends-see-controls')).toHaveTextContent('friends|true')
    expect(within(section).queryAllByRole('link', { name: /^(Friends|Requests)/ })).toHaveLength(0)
  })

  it('falls back to private and hidden details when there is no prefs row', async () => {
    getCalendarPrefsMock.mockResolvedValue(null)
    await renderMe()
    expect(screen.getByTestId('friends-see-controls')).toHaveTextContent('private|false')
  })

  // #828: Templates is sidebar-only, so phones reach it through this row.
  it('lists Daily check-in, Goals, Templates, Settings, Integrations and Tokens, in that order, under Account', async () => {
    await renderMe()
    const nav = screen.getByRole('navigation', { name: 'Account' })
    const links = within(nav).getAllByRole('link')
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Daily check-in', '/check-in?from=me'],
      ['Goals', '/goals'],
      ['Templates', '/templates?from=me'],
      ['Settings', '/settings?from=me'],
      ['Integrations', '/settings?from=me#integrations'],
      ['Tokens42', '/tokens'],
    ])
  })

  it('orders the page: profile card, What friends see, My gear, Account, Sign out', async () => {
    await renderMe()
    const order = [
      screen.getByRole('heading', { level: 2, name: 'Ada Lovelace' }),
      screen.getByRole('region', { name: 'What friends see' }),
      screen.getByRole('region', { name: 'My gear' }),
      screen.getByRole('navigation', { name: 'Account' }),
      screen.getByRole('button', { name: 'Sign out' }),
    ]
    order.slice(1).forEach((later, i) => {
      expect(order[i]?.compareDocumentPosition(later)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    })
  })

  it('offers Sign out as a submit button in a form', async () => {
    await renderMe()
    const signOut = screen.getByRole('button', { name: 'Sign out' })
    expect(signOut).toHaveAttribute('type', 'submit')
    expect(signOut.closest('form')).not.toBeNull()
    expect(signOut.className.split(/\s+/)).toContain('min-h-12')
  })

  it("clears this tab's kept chat data on Sign out", async () => {
    const keptKey = `${KEPT_CHAT_PREFIXES[0]}conv-1`
    sessionStorage.setItem(keptKey, '[]')
    await renderMe()
    await act(async () => screen.getByRole('button', { name: 'Sign out' }).click())
    expect(sessionStorage.getItem(keptKey)).toBeNull()
  })

  it('takes this device off push when Sign out is pressed', async () => {
    installPushBrowser()
    unsubscribeFromPush.mockResolvedValue({ data: { success: true } })
    await renderMe()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(unsubscribeFromPush).toHaveBeenCalledWith(DEVICE_ENDPOINT))
    removePushBrowser()
  })

  it('is a form-width page (max-w-2xl) in a reveal ViewTransition', async () => {
    await renderMe()
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-enter', 'reveal-enter')
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-default', 'none')
    expect(screen.getByTestId('stagger-reveal')).toHaveClass('mx-auto', 'max-w-2xl', 'space-y-6')
  })

  it('joins the profile and its friend counts in one card', async () => {
    await renderMe()
    const heading = screen.getAllByRole('heading', { level: 2 })[0]!
    const card = heading.closest<HTMLElement>('.bg-card.border-border.rounded-xl.border')
    expect(card).not.toBeNull()
    expect(card).toHaveClass('p-4', 'sm:p-6')
    const friends = within(card!).getByRole('link', { name: 'Friends 3' })
    expect(within(card!).getByRole('link', { name: 'Requests 1' })).toBeInTheDocument()
    const preview = within(card!).getByRole('link', { name: 'Preview as a friend sees it' })
    expect(preview.compareDocumentPosition(friends)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    // The other sections stay flat.
    expect(screen.getByRole('region', { name: 'What friends see' }).closest('.bg-card')).toBeNull()
  })

  it('passes axe', async () => {
    await renderMe()
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
