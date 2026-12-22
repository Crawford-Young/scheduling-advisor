import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ReflectionsPage from './page'

const authMock = vi.hoisted(() => vi.fn())
const listConversationsMock = vi.hoisted(() => vi.fn())
const getYourDaysMock = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})

vi.mock('@/auth', () => ({ auth: () => authMock() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
}))
vi.mock('@/server/queries/conversations', () => ({
  listConversations: () => listConversationsMock(),
}))
// Spied on only to prove the page reads no day ratings (cybond-specs#55).
vi.mock('@/server/queries/day-ratings', () => ({
  getYourDays: () => getYourDaysMock(),
}))
vi.mock('@/components/reflections/check-in-hash-redirect', () => ({
  CheckInHashRedirect: () => <span data-testid="hash-redirect" />,
}))
vi.mock('@/components/reflections/conversation-table', () => ({
  ConversationTable: ({
    conversations,
    filtered,
  }: {
    readonly conversations: readonly unknown[]
    readonly filtered?: boolean
  }) => (
    <p>
      {conversations.length} conversations, filtered: {String(filtered)}
    </p>
  ),
}))
vi.mock('@/components/reflections/conversation-filters', () => ({
  ConversationFilters: () => <p>filters</p>,
}))
vi.mock('@/components/reflections/new-conversation-button', () => ({
  NewConversationButton: () => <button type="button">New conversation</button>,
}))
vi.mock('@/components/ads/member-ad', () => ({
  MemberAd: () => <div data-testid="member-ad" />,
}))

vi.mock('@/lib/ui', () => ({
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
}))

describe('ReflectionsPage', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'user-1' } })
    listConversationsMock.mockReset().mockResolvedValue([])
    getYourDaysMock.mockReset()
  })

  it('redirects to /login when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null as never)
    await expect(ReflectionsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Freflections')
  })

  // axe page-has-heading-one (#104). Outside the stagger: StaggerReveal wraps
  // each child in an in-flow box, so a hidden heading inside would still open
  // a space-y gap above the filters.
  it('names the page with one visually hidden h1 outside the stagger', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    // getByRole throws unless exactly one h1 matches.
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('Reflections')
    expect(heading).toHaveClass('sr-only')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(heading)
    expect(screen.getByTestId('stagger-reveal')).toHaveClass('mx-auto', 'max-w-5xl')
  })

  // Data surface: the control row sits 16px over the table it filters.
  it('keeps the filter row tight to the table', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    const stagger = screen.getByTestId('stagger-reveal')
    expect(stagger).toHaveClass('space-y-4')
    expect(stagger.children).toHaveLength(2)
    expect(stagger.firstElementChild).toContainElement(screen.getByText('filters'))
    expect(stagger.lastElementChild).toHaveTextContent('0 conversations')
  })

  // #804: the daily check-in is its own page (/check-in); Reflections opens
  // on the conversations, with "New conversation" in their control row.
  it('leads with the conversations and embeds no day check-in', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByRole('heading', { name: /^Today · / })).toBeNull()
    expect(document.getElementById('day-check-in')).toBeNull()
    const stagger = screen.getByTestId('stagger-reveal')
    expect(stagger.firstElementChild).toContainElement(screen.getByText('New conversation'))
    const list = screen.getByText(/conversations, filtered/)
    expect(
      screen.getByText('New conversation').compareDocumentPosition(list) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  // #818: old /reflections#day-check-in bookmarks land on /check-in.
  it('mounts the hash redirect for old day-check-in bookmarks', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('hash-redirect')).toBeInTheDocument()
  })

  // cybond-specs#55: "Your days" lives on /check-in; this page is just the chat.
  it('shows no Your days and reads no day ratings', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByRole('region', { name: 'Your days' })).toBeNull()
    expect(getYourDaysMock).not.toHaveBeenCalled()
  })

  // F-02: the table tells "nothing yet" apart from "nothing matches".
  it('marks the table unfiltered with no type or query', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByText('0 conversations, filtered: false')).toBeInTheDocument()
  })

  it('treats an unknown type as unfiltered', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({ type: 'bogus' }) }))
    expect(screen.getByText('0 conversations, filtered: false')).toBeInTheDocument()
  })

  it('marks the table filtered when a type is chosen', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({ type: 'check_in' }) }))
    expect(screen.getByText('0 conversations, filtered: true')).toBeInTheDocument()
  })

  it('marks the table filtered when a query is set', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({ q: 'walk' }) }))
    expect(screen.getByText('0 conversations, filtered: true')).toBeInTheDocument()
  })

  // #129: the ad unit ends the page, outside the stagger, so a member who sees
  // no ad gets no empty stagger box (and no space-y gap) in its place.
  it('ends the page with the member ad, outside the stagger', async () => {
    const { container } = render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    const ad = screen.getByTestId('member-ad')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(ad)
    expect(container.lastElementChild).toBe(ad)
  })
})
