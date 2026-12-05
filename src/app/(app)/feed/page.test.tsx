import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import FeedPage from './page'

const authMock = vi.fn()
const searchUsersMock = vi.fn()

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({
      children,
      enter,
      exit,
      default: defaultTransition,
    }: {
      readonly children: React.ReactNode
      readonly enter?: string
      readonly exit?: string
      readonly default?: string
    }) => (
      <div
        data-testid="view-transition"
        data-enter={enter}
        data-exit={exit}
        data-default={defaultTransition}
      >
        {children}
      </div>
    ),
  }
})

vi.mock('@/auth', () => ({ auth: () => authMock() }))

vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
}))

vi.mock('@/server/queries/profile', () => ({
  searchUsers: (...args: unknown[]) => searchUsersMock(...args),
}))

vi.mock('@/components/profile/people-search-input', () => ({
  PeopleSearchInput: () => <div data-testid="people-search-input" />,
}))

vi.mock('@/components/profile/person-card', () => ({
  PersonCard: ({
    result,
  }: {
    result: { username: string; name: string | null; image: string | null }
  }) => (
    <div data-testid="person-card">
      {result.name ?? `@${result.username}`} @{result.username}
    </div>
  ),
}))

vi.mock('@/components/ads/member-ad', () => ({
  MemberAd: () => <div data-testid="member-ad" />,
}))

vi.mock('@/lib/ui', () => ({
  EmptyState: ({ message }: { message: string }) => <p>{message}</p>,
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

function pageArgs(q?: string) {
  return {
    searchParams: Promise.resolve(q === undefined ? {} : { q }),
  }
}

describe('FeedPage', () => {
  beforeEach(() => {
    authMock.mockReset()
    searchUsersMock.mockReset().mockResolvedValue([])
  })

  it('redirects to /login when unauthenticated', async () => {
    authMock.mockResolvedValue(null)

    await expect(FeedPage(pageArgs('ada'))).rejects.toThrow('REDIRECT')
  })

  it('shows the search prompt and does not call searchUsers when q is empty', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })

    render(await FeedPage(pageArgs()))

    expect(screen.getByText('Search for people by name or username.')).toBeInTheDocument()
    expect(searchUsersMock).not.toHaveBeenCalled()
  })

  it('shows the search prompt and does not call searchUsers when q is whitespace', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })

    render(await FeedPage(pageArgs('   ')))

    expect(screen.getByText('Search for people by name or username.')).toBeInTheDocument()
    expect(searchUsersMock).not.toHaveBeenCalled()
  })

  it('renders each result as a person card when q has matches', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    searchUsersMock.mockResolvedValue([
      { username: 'ada', name: 'Ada Lovelace', image: null },
      { username: 'carol', name: null, image: null },
    ])

    render(await FeedPage(pageArgs('a')))

    expect(searchUsersMock).toHaveBeenCalledWith('viewer-1', 'a')
    expect(screen.getAllByTestId('person-card')).toHaveLength(2)
    expect(screen.getByText('Ada Lovelace @ada')).toBeInTheDocument()
    expect(screen.getByText('@carol @carol')).toBeInTheDocument()
  })

  it('shows a no-results message when q has no matches', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    searchUsersMock.mockResolvedValue([])

    render(await FeedPage(pageArgs('zzz')))

    expect(screen.getByText('No people found.')).toBeInTheDocument()
  })

  it('exposes a visible "People" heading, matching the sidebar label and search index', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })

    render(await FeedPage(pageArgs()))

    expect(screen.getByRole('heading', { name: 'People' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'People' })).not.toHaveClass('sr-only')
  })

  it('always renders the people search input', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })

    render(await FeedPage(pageArgs('ada')))

    expect(screen.getByTestId('people-search-input')).toBeInTheDocument()
  })

  // axe page-has-heading-one (#104). Outside the stagger: StaggerReveal wraps
  // each child in an in-flow box, so a heading inside would still open
  // a space-y gap above the search input.
  it('titles the page with one visible h1 named People outside the stagger', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })

    render(await FeedPage(pageArgs()))

    // getByRole throws unless exactly one h1 matches.
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('People')
    expect(heading).not.toHaveClass('sr-only')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(heading)
  })

  it('wraps the page in a reveal ViewTransition with a StaggerReveal container', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })

    render(await FeedPage(pageArgs('ada')))

    const viewTransition = screen.getByTestId('view-transition')
    expect(viewTransition).toHaveAttribute('data-enter', 'reveal-enter')
    expect(viewTransition).toHaveAttribute('data-default', 'none')
    const staggerReveal = screen.getByTestId('stagger-reveal')
    expect(staggerReveal).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
  })

  // #129: the ad unit ends the page, outside the stagger, so a member who sees
  // no ad gets no empty stagger box (and no space-y gap) in its place.
  it('ends the page with the member ad, outside the stagger', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    const { container } = render(await FeedPage(pageArgs()))
    const ad = screen.getByTestId('member-ad')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(ad)
    expect(container.lastElementChild).toBe(ad)
  })
})
